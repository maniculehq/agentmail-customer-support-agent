import { Database } from "bun:sqlite";
import { z } from "zod";
import { answer } from "./answers";
import { eventSchema, messageSchema, review, sender, type Event } from "./events";

const jobSchema = z.object({
  id: z.string(),
  thread: z.string(),
  payload: z.string(),
  step: z.enum(["queued", "reply", "label", "draft", "notify"]),
  intent: z.string().nullable(),
  started: z.number().nullable(),
  body: z.string().nullable(),
  customer: z.string().nullable(),
  replies: z.number(),
  human: z.number(),
  cutoff: z.number(),
  failures: z.number(),
  advice: z.enum(["waiting", "reply", "escalate"]).nullable(),
  proposal: z.string().nullable(),
});
export interface Mail {
  get(message: string): Promise<unknown>;
  labels(thread: string): Promise<string[]>;
  reply(message: string, to: string, text: string, key: string): Promise<unknown>;
  label(thread: string): Promise<unknown>;
  hasDraft(message: string, key: string): Promise<boolean>;
  draft(message: string, to: string, text: string, key: string): Promise<unknown>;
  research?(message: z.infer<typeof messageSchema>): Promise<string[]>;
  notify(mid: string, to: string, text: string, key: string): Promise<unknown>;
}

export function support(db: Database, inbox: string, reviewer: string, mail: Mail) {
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS config(singleton INTEGER PRIMARY KEY, inbox TEXT, reviewer TEXT);
    CREATE TABLE IF NOT EXISTS blocked(address TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS tickets(thread TEXT PRIMARY KEY, customer TEXT,
      replies INTEGER DEFAULT 0, human INTEGER DEFAULT 0, cutoff INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, thread TEXT, payload TEXT,
      step TEXT DEFAULT 'queued', started INTEGER, body TEXT, due INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, held_step TEXT, notes TEXT, advice TEXT, proposal TEXT, intent TEXT);
  `);
  for (const column of ["notes", "advice", "proposal", "intent"]) {
    if (!db.query("SELECT 1 FROM pragma_table_info('jobs') WHERE name=?").get(column))
      db.exec(`ALTER TABLE jobs ADD COLUMN ${column} TEXT`);
  }
  db.run("INSERT OR IGNORE INTO config VALUES(1,?,?)", [inbox, reviewer]);
  if (
    inbox === reviewer ||
    !db.query("SELECT 1 FROM config WHERE inbox=? AND reviewer=?").get(inbox, reviewer)
  )
    throw Error("Use distinct, fixed support and reviewer mailboxes");

  const enqueue = db.transaction((event: Event) => {
    if (event.event_type !== "message.received") {
      const feedback = event.event_type === "message.bounced" ? event.bounce : event.complaint;
      if (feedback.inbox_id !== inbox) return false;
      for (const recipient of feedback.recipients) {
        db.run("INSERT OR IGNORE INTO blocked VALUES(?)", [
          typeof recipient === "string" ? recipient : recipient.address,
        ]);
      }
      return true;
    }
    const { inbox_id, thread_id, message_id } = event.message;
    if (inbox_id !== inbox) return false;
    const id = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify([inbox, message_id]))
      .digest("hex");
    db.run("INSERT OR IGNORE INTO tickets(thread) VALUES(?)", [thread_id]);
    db.run("INSERT OR IGNORE INTO jobs(id,thread,payload) VALUES(?,?,?)", [
      id,
      thread_id,
      JSON.stringify(event),
    ]);
    return true;
  });

  // One process, one writer. A failed step blocks later jobs in that thread only.
  let busy = false;
  async function tick() {
    if (busy) return false;
    const row = db
      .query(
        `
      SELECT j.*, t.customer, t.replies, t.human, t.cutoff FROM jobs j JOIN tickets t USING(thread)
      WHERE j.rowid IN (SELECT min(rowid) FROM jobs
        WHERE step NOT IN ('done','skipped','manual') GROUP BY thread)
      AND due <= ? ORDER BY j.rowid LIMIT 1
    `,
      )
      .get(Date.now());
    if (!row) return false;
    const {
      id,
      thread,
      payload,
      step,
      started,
      intent,
      body,
      customer,
      replies,
      human,
      cutoff,
      failures,
      advice,
      proposal,
    } = jobSchema.parse(row);
    const event = eventSchema.parse(JSON.parse(payload));
    if (event.event_type !== "message.received") throw Error("Invalid queued event");
    const message = event.message;
    const mid = message.message_id;
    const key = step + "-" + id;
    function advance(next: string, text = body) {
      db.run(
        "UPDATE jobs SET step=?, body=?, started=NULL, intent=NULL, due=0, failures=0 WHERE id=?",
        [next, text, id],
      );
      return true;
    }
    function hold() {
      db.transaction(() => {
        db.run("UPDATE tickets SET human=1 WHERE thread=?", [thread]);
        db.run("UPDATE jobs SET held_step=step, step='manual' WHERE id=?", [id]);
      })();
      console.warn("Human reconciliation required", key);
      return true;
    }

    busy = true;
    try {
      if (step === "queued" && advice === "waiting") {
        db.run("UPDATE jobs SET advice='escalate' WHERE id=? AND advice='waiting'", [id]);
      }
      if (step === "queued" && (human || Date.parse(message.timestamp) <= cutoff))
        return advance("skipped");
      const live = messageSchema.parse(await mail.get(mid));
      const labels = await mail.labels(thread);
      const owned = labels.includes(review);
      if (owned && (step === "queued" || step === "reply")) return hold();
      if (!owned && (step === "draft" || step === "notify")) return hold();

      const to = sender(message, live);
      if (
        !to ||
        to.toLowerCase() === inbox ||
        to.toLowerCase() === reviewer ||
        (customer && customer !== to) ||
        db.query("SELECT 1 FROM blocked WHERE address=?").get(to.toLowerCase())
      ) {
        return step === "queued" ? advance("skipped") : hold();
      }
      if (step === "queued") {
        const match = !live.attachments.length && answer(live.subject, live.extractedText);
        // Research can supply private reviewer context, never automatic reply text.
        const notes =
          !match && mail.research ? await mail.research(live).catch(() => ["Lookup failed"]) : [];

        return db.transaction(() => {
          db.run("UPDATE tickets SET customer=? WHERE thread=?", [to, thread]);
          if (
            match &&
            replies < 2 &&
            (advice === null || (advice === "reply" && proposal === match.answer))
          ) {
            db.run("UPDATE tickets SET replies=replies+1 WHERE thread=?", [thread]);
            return advance("reply", match.answer);
          }
          db.run("UPDATE tickets SET human=1 WHERE thread=?", [thread]);
          db.run("UPDATE jobs SET notes=coalesce(notes,?) WHERE id=?", [JSON.stringify(notes), id]);
          return advance(
            "label",
            proposal ||
              (match
                ? match.answer
                : "Thanks for reaching out. Can you share which step you were on and what you expected to happen?"),
          );
        })();
      }
      if (!body || !customer || customer !== to) return hold();
      if (
        step === "reply" &&
        (live.attachments.length || answer(live.subject, live.extractedText)?.answer !== body)
      )
        return hold();
      if (step === "notify" && db.query("SELECT 1 FROM blocked WHERE address=?").get(reviewer))
        return hold();

      const notice = "Review the reply draft in support thread " + thread;
      const request = JSON.stringify({
        key,
        inbox,
        thread,
        mid,
        method: step === "notify" ? "forward" : step,
        to: step === "notify" ? reviewer : to,
        text: step === "notify" ? notice : body,
      });
      if (started !== null && intent !== request) return hold();

      // Record intent before crossing the network. Never recreate an ambiguous draft.
      if (step === "label" && owned) return started === null ? hold() : advance("draft");
      if (started !== null) {
        if (step === "label") return hold();
        if (step === "draft") return (await mail.hasDraft(mid, key)) ? advance("notify") : hold();
        if (Date.now() < started || Date.now() - started >= 23 * 3600_000) return hold();
      } else {
        db.run("UPDATE jobs SET started=?,intent=? WHERE id=?", [Date.now(), request, id]);
      }

      switch (step) {
        case "reply":
          await mail.reply(mid, to, body, key);
          return advance("done");
        case "label":
          await mail.label(thread);
          return advance("draft");
        case "draft":
          await mail.draft(mid, to, body, key);
          return advance("notify");
        case "notify":
          await mail.notify(mid, reviewer, notice, key);
          return advance("done");
      }
    } catch {
      if (failures >= 9) return hold();
      console.warn("Retry in 30 seconds", key);
      db.run("UPDATE jobs SET failures=failures+1,due=? WHERE id=?", [Date.now() + 30_000, id]);
      return true;
    } finally {
      busy = false;
    }
  }

  // Offline operator action only, after accounting for every outstanding effect.
  async function resume(thread: string) {
    if (busy || (await mail.labels(thread)).includes(review)) throw Error("Still under review");
    db.transaction(() => {
      if (
        db
          .query("SELECT 1 FROM jobs WHERE thread=? AND step IN ('reply','label','draft','notify')")
          .get(thread)
      )
        throw Error("Finish pending operations first");
      const updated = db.run(
        "UPDATE tickets SET human=0,replies=0,cutoff=? WHERE thread=? AND human=1",
        [Date.now(), thread],
      );
      if (!updated.changes) throw Error("No handoff");
      db.run("UPDATE jobs SET step='skipped' WHERE thread=? AND step='queued'", [thread]);
    })();
  }
  return { enqueue, tick, resume };
}
