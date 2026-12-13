// Portable ingress for a custom channel. The supervised Bun worker owns external writes.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import { eventSchema, messageSchema, sender, review } from "./events";

export function channel(path: string, inbox: string, operator: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
  if (!db.prepare("SELECT 1 FROM config WHERE inbox=? AND reviewer=?").get(inbox, operator))
    throw Error("Start the worker first and check the configured mailboxes");
  const ticket = db.prepare("SELECT * FROM tickets WHERE thread=?");
  const pending = db.prepare(
    "SELECT 1 FROM jobs WHERE id=? AND advice='waiting' AND step='queued'",
  );
  return {
    admit(payload: unknown) {
      const event = eventSchema.parse(payload);
      if (event.event_type !== "message.received") {
        const item = event.event_type === "message.bounced" ? event.bounce : event.complaint;
        if (item.inbox_id !== inbox) throw Error("Wrong inbox");
        for (const r of item.recipients)
          db.prepare("INSERT OR IGNORE INTO blocked VALUES(?)").run(
            typeof r === "string" ? r : r.address,
          );
        return;
      }
      const message = event.message;
      const { thread_id: thread, message_id: mid } = message;
      if (message.inbox_id !== inbox) throw Error("Wrong inbox");
      const id = createHash("sha256")
        .update(JSON.stringify([inbox, mid]))
        .digest("hex");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("INSERT OR IGNORE INTO tickets(thread) VALUES(?)").run(thread);
        db.prepare(
          "INSERT OR IGNORE INTO jobs(id,thread,payload,advice,due) VALUES(?,?,?,'waiting',?)",
        ).run(id, thread, JSON.stringify(event), Date.now() + 120_000);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (!pending.get(id)) return;
      const original = z
        .object({ payload: z.string() })
        .parse(db.prepare("SELECT payload FROM jobs WHERE id=?").get(id));
      const saved = eventSchema.parse(JSON.parse(original.payload));
      if (
        saved.event_type !== "message.received" ||
        JSON.stringify(saved.message) !== JSON.stringify(message)
      )
        throw Error("Delivery changed");
      return { id, thread, mid, message };
    },
    context(
      message: Extract<z.infer<typeof eventSchema>, { event_type: "message.received" }>["message"],
      data: unknown,
      labels: string[],
    ) {
      const live = messageSchema.parse(data);
      const to = sender(message, live);
      const row = ticket.get(message.thread_id);
      if (
        !row ||
        row.human ||
        labels.includes(review) ||
        !to ||
        (row.customer && row.customer !== to) ||
        [inbox, operator].includes(to.toLowerCase()) ||
        db.prepare("SELECT 1 FROM blocked WHERE address=?").get(to.toLowerCase())
      )
        return;
      return {
        messageId: live.messageId,
        threadId: live.threadId,
        subject: live.subject,
        extractedText: live.extractedText,
        attachments: live.attachments,
      };
    },
    propose(
      metadata: unknown,
      mid: string,
      action: "reply" | "escalate",
      text: string,
      expectedThread?: string,
      reason?: string,
    ) {
      const { thread } = z.object({ thread: z.string().min(1) }).parse(metadata);
      if (expectedThread !== undefined && thread !== expectedThread) throw Error("Wrong thread");
      const id = createHash("sha256")
        .update(JSON.stringify([inbox, mid]))
        .digest("hex");
      const result = db
        .prepare(
          `UPDATE jobs SET advice=?,proposal=?,notes=?,due=0 WHERE id=? AND thread=? AND step='queued'
        AND advice='waiting' AND due>? AND EXISTS(SELECT 1 FROM tickets WHERE thread=? AND human=0)`,
        )
        .run(
          action,
          z.string().trim().min(1).max(8000).parse(text),
          reason ? JSON.stringify([reason.slice(0, 1000)]) : null,
          id,
          thread,
          Date.now(),
          thread,
        );
      return { queued: result.changes === 1 };
    },
    close() {
      db.close();
    },
  };
}
