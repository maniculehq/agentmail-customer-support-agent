import { afterAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiver } from "./events";
import { inbox, mailbox, received, reviewer, secret, signed } from "./fixture";
import { support } from "./queue";

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const close of cleanup.splice(0)) close();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "support-"));
  const path = join(dir, "test.sqlite");
  const box = mailbox();
  let db = new Database(path);
  let agent = support(db, inbox, reviewer, box.mail);
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true });
  });
  return {
    ...box,
    get db() {
      return db;
    },
    get agent() {
      return agent;
    },
    get deliver() {
      return receiver(secret, agent.enqueue);
    },
    restart() {
      db.close();
      db = new Database(path);
      db.run("UPDATE jobs SET due=0");
      agent = support(db, inbox, reviewer, box.mail);
    },
    async drain() {
      for (let i = 0; i < 20; i++) if (!(await agent.tick())) return;
      throw Error("Worker did not settle");
    },
  };
}

test("concurrent deliveries and competing ticks reserve one reply", async () => {
  const s = setup();
  const event = received("one");
  const results = await Promise.all([
    s.deliver(signed(event)),
    s.deliver(signed({ ...event, event_id: "new" })),
  ]);
  expect(results.map((r) => r.status)).toEqual([204, 204]);
  await Promise.all([s.agent.tick(), s.agent.tick()]);
  await s.drain();
  expect(s.attempts).toHaveLength(1);
  expect(s.db.query("SELECT replies FROM tickets").get()).toEqual({ replies: 1 });
});

test("failure before commit returns 503 and redelivery recovers", async () => {
  const s = setup();
  s.db.exec("CREATE TRIGGER fail BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'disk'); END");
  const event = received("one");
  expect((await s.deliver(signed(event))).status).toBe(503);
  expect(s.db.query("SELECT * FROM tickets").get()).toBeNull();
  s.db.exec("DROP TRIGGER fail");
  expect((await s.deliver(signed(event))).status).toBe(204);
  await s.drain();
  expect(s.attempts[0]).toStartWith("reply-");
});

test("commit survives a crash before acknowledgment", async () => {
  const s = setup();
  const lostAck = receiver(secret, (event) => {
    s.agent.enqueue(event);
    throw Error("lost ack");
  });
  const event = received("one");
  expect((await lostAck(signed(event))).status).toBe(503);
  s.restart();
  await s.drain();
  expect(s.effects.size).toBe(1);
  await s.deliver(signed(event));
  await s.drain();
  expect(s.attempts).toHaveLength(1);
});

for (const step of ["reply", "label", "draft", "notify"]) {
  test("restart after acceptance before checkpoint of " + step, async () => {
    const s = setup();
    if (step !== "reply") s.message.extractedText = "Refund please";
    // Abort exactly the local completion write after the external effect succeeds.
    s.db.exec(`CREATE TRIGGER crash BEFORE UPDATE OF step ON jobs
      WHEN OLD.step='${step}' BEGIN SELECT RAISE(ABORT,'crash'); END`);
    await s.deliver(signed(received("one")));
    await s.drain();
    expect(s.db.query("SELECT step FROM jobs WHERE started IS NOT NULL").get()).toEqual({ step });
    const first = s.attempts.at(-1);
    expect(first).toBeDefined();
    s.db.exec("DROP TRIGGER crash");
    s.restart();
    await s.drain();
    expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "done" });
    expect(s.effects.size).toBe(step === "reply" ? 1 : 3);
    expect(s.attempts.filter((k) => k === first)).toHaveLength(
      step === "reply" || step === "notify" ? 2 : 1,
    );
  });
}

test("expired send intent requires reconciliation", async () => {
  const s = setup();
  await s.deliver(signed(received("one")));
  await s.agent.tick();
  const send = s.mail.reply;
  s.mail.reply = async () => {
    throw Error("ambiguous");
  };
  await s.agent.tick();
  s.mail.reply = send;
  expect(s.db.query("SELECT 1 AS recorded FROM jobs WHERE intent IS NOT NULL").get()).toEqual({
    recorded: 1,
  });
  s.db.run("UPDATE jobs SET started=1 WHERE step='reply'");
  s.restart();
  await s.drain();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
  expect(s.attempts).toHaveLength(0);
});

test("missing draft after ambiguous create never triggers another create", async () => {
  const s = setup();
  s.message.extractedText = "Billing";
  await s.deliver(signed(received("one")));
  await s.agent.tick();
  await s.agent.tick();
  const create = s.mail.draft;
  s.mail.draft = async () => {
    throw Error("ambiguous");
  };
  await s.agent.tick();
  s.mail.draft = create;
  expect(s.db.query("SELECT 1 AS recorded FROM jobs WHERE intent IS NOT NULL").get()).toEqual({
    recorded: 1,
  });
  s.restart();
  await s.drain();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
  expect(s.attempts).toEqual(["label"]);
});

for (const change of [
  { from: "other@example.org" },
  { to: ["other@example.org"] },
  { cc: ["extra@example.org"] },
  { bcc: ["extra@example.org"] },
  { replyTo: ["other@example.org"] },
  { headers: { "RePlY-To": "other@example.org" } },
  { headers: { "Auto-Submitted": "no" } },
  { authenticationResults: { dmarc: "fail" } },
]) {
  test("recheck before sending rejects " + JSON.stringify(change), async () => {
    const s = setup();
    await s.deliver(signed(received("one")));
    await s.agent.tick();
    expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "reply" });
    Object.assign(s.message, change);
    await s.drain();
    expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
    expect(s.attempts).toHaveLength(0);
  });
}

test("Auto-Submitted on the webhook alone prevents any reply", async () => {
  const s = setup();
  const event = received("one");
  Object.assign(event.message, { headers: { "auto-SUBMITTED": "auto-replied" } });
  expect((await s.deliver(signed(event))).status).toBe(204);
  await s.drain();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "skipped" });
  expect(s.attempts).toHaveLength(0);
});

test("third known question becomes a single unsent draft even after restart", async () => {
  const s = setup();
  for (const id of ["1", "2", "3", "4"]) await s.deliver(signed(received(id)));
  await s.agent.tick();
  s.restart();
  await s.drain();
  expect(s.attempts.map((k) => k.split("-")[0])).toEqual([
    "reply",
    "reply",
    "label",
    "draft",
    "notify",
  ]);
});

test("external handoff between decision and dispatch vetoes a planned reply", async () => {
  const s = setup();
  await s.deliver(signed(received("one")));
  await s.agent.tick();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "reply" });
  s.owned.add("report");
  await s.drain();
  expect(s.attempts).toHaveLength(0);
  expect(s.db.query("SELECT human FROM tickets").get()).toEqual({ human: 1 });
});

test("only explicit release allows new mail, never auto-sends the draft or backlog", async () => {
  const s = setup();
  s.message.extractedText = "Please refund this";
  await s.deliver(signed(received("one")));
  await s.drain();
  expect(s.attempts.map((k) => k.split("-")[0])).toEqual(["label", "draft", "notify"]);
  await expect(s.agent.resume("report")).rejects.toThrow("Still under review");
  s.owned.clear();
  s.message.extractedText = "Why is my export empty?";
  await s.deliver(signed(received("two")));
  await s.drain();
  expect(s.attempts).toHaveLength(3);
  await s.agent.resume("report");
  await Bun.sleep(5);
  await s.deliver(signed(received("three")));
  await s.drain();
  expect([...s.effects.values()].at(-1)).toContain("on three · Clear the date filter");
  expect(s.attempts).toHaveLength(4);
});

const ids = { inbox_id: inbox, thread_id: "old", message_id: "old" };
for (const event of [
  received("one"),
  {
    type: "event",
    event_id: "b",
    event_type: "message.bounced",
    bounce: { ...ids, recipients: [{ address: "rae@example.org" }] },
  },
  {
    type: "event",
    event_id: "c",
    event_type: "message.complained",
    complaint: { ...ids, recipients: ["RAE@example.org"] },
  },
]) {
  test("tampered signature rejects " + event.event_type, async () => {
    const s = setup();
    const request = signed(event);
    request.headers.set("svix-signature", "v1,invalid");
    expect((await s.deliver(request)).status).toBe(401);
    expect(s.db.query("SELECT * FROM blocked").get()).toBeNull();
    expect(s.db.query("SELECT * FROM jobs").get()).toBeNull();
  });
  if (event.event_type === "message.received") continue;
  test(event.event_type + " suppresses even a reserved reply after restart", async () => {
    const s = setup();
    await s.deliver(signed(received("one")));
    await s.agent.tick();
    expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "reply" });
    expect((await s.deliver(signed(event))).status).toBe(204);
    s.restart();
    await s.drain();
    expect(s.attempts).toHaveLength(0);
    expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
  });
}

test("changed send content after a lost acknowledgment cannot reuse the key", async () => {
  const s = setup();
  await s.deliver(signed(received("one")));
  await s.agent.tick();
  const accepted = s.mail.reply;
  s.mail.reply = async (...args) => {
    await accepted(...args);
    throw Error("ack lost");
  };
  await s.agent.tick();
  expect(s.effects.size).toBe(1);
  s.db.run("UPDATE jobs SET intent='changed' WHERE step='reply'");
  s.restart();
  await s.drain();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
  expect(s.attempts).toHaveLength(1);
});

test("reviewer complaint prevents forwarding after draft creation", async () => {
  const s = setup();
  s.message.extractedText = "Refund?";
  await s.deliver(signed(received("one")));
  for (let i = 0; i < 3; i++) await s.agent.tick();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "notify" });
  const event = {
    type: "event",
    event_id: "complaint",
    event_type: "message.complained",
    complaint: { ...ids, recipients: [reviewer] },
  };
  expect((await s.deliver(signed(event))).status).toBe(204);
  await s.drain();
  expect(s.db.query("SELECT step FROM jobs").get()).toEqual({ step: "manual" });
  expect(s.attempts.map((k) => k.split("-")[0])).toEqual(["label", "draft"]);
});

test("unrelated subject, paraphrase and source link use the Markdown answer", async () => {
  const s = setup();
  s.message.subject = "Getting started";
  s.message.extractedText = "Could you tell me how to set up my webhook?";
  await s.deliver(signed(received("question")));
  await s.drain();
  expect([...s.effects.values()]).toEqual([
    "Reply to rae@example.org on question · Open Webhooks in the Console, add your HTTPS endpoint and choose which events to receive.\n\nhttps://docs.agentmail.to/webhooks",
  ]);
});

test("a follow-up uses the prior topic across restart", async () => {
  const s = setup();
  s.message.extractedText = "Could you please turn on my email alerts?";
  await s.deliver(signed(received("first")));
  await s.drain();
  expect([...s.effects.values()][0]).toContain("enable Email");
  s.restart();
  s.message.extractedText = "What about turning them off?";
  await s.deliver(signed(received("second")));
  await s.drain();
  expect([...s.effects.values()][1]).toContain("disable Email");
});

test("a question in extracted attachment text can be answered", async () => {
  const s = setup();
  s.message.extractedText = "Please see attached.";
  Object.assign(s.message, { attachments: [{ attachmentId: "file" }] });
  s.mail.files = async () => ["Where can I enable email alerts?"];
  await s.deliver(signed(received("file")));
  await s.drain();
  expect([...s.effects.values()][0]).toContain("enable Email");
});

test("a second high-risk attachment vetoes the first match", async () => {
  const s = setup();
  s.message.extractedText = "See attached";
  Object.assign(s.message, { attachments: [{ attachmentId: "a" }, { attachmentId: "b" }] });
  s.mail.files = async () => ["Where can I enable email alerts?", "Refund my invoice"];
  await s.deliver(signed(received("files")));
  await s.drain();
  expect(s.attempts.map((k) => k.split("-")[0])).toEqual(["label", "draft", "notify"]);
});

for (const [subject, question] of [
  ["Billing dispute", "How do I enable email alerts?"],
  ["Frustrated", "Where can I set up webhooks?"],
  ["Email", "Can I enable email alerts on a satellite?"],
  ["Help", "Please change my account"],
  ["Settings", "Enable email alerts and refund my payment"],
  ["Help", "What about turning them off?"],
]) {
  test("human review for " + subject + " / " + question, async () => {
    const s = setup();
    s.message.subject = subject!;
    s.message.extractedText = question!;
    await s.deliver(signed(received("question")));
    await s.drain();
    expect(s.attempts.map((k) => k.split("-")[0])).toEqual(["label", "draft", "notify"]);
  });
}

test("release waits for draft disposal, skips backlog and starts a fresh budget", async () => {
  const s = setup();
  for (const id of ["first", "second", "third"]) await s.deliver(signed(received(id)));
  await s.drain();
  expect(s.attempts).toHaveLength(5);
  s.owned.clear();
  s.mail.clear = async () => false;
  await s.agent.releaseReviewed();
  expect(s.db.query("SELECT human FROM tickets").get()).toEqual({ human: 2 });
  await s.deliver(signed(received("backlog")));
  s.mail.clear = async () => true;
  await s.agent.releaseReviewed();
  expect(s.db.query("SELECT human,replies FROM tickets").get()).toEqual({ human: 0, replies: 0 });
  await Bun.sleep(5);
  await s.deliver(signed(received("fresh")));
  await s.drain();
  expect(s.attempts).toHaveLength(6);
  expect([...s.effects.values()].at(-1)).toContain("on fresh");
});

test("label removal cannot release an ambiguous send", async () => {
  const s = setup();
  await s.deliver(signed(received("one")));
  await s.agent.tick();
  s.owned.add("report");
  await s.agent.tick();
  s.owned.clear();
  await s.agent.releaseReviewed();
  expect(s.db.query("SELECT human FROM tickets").get()).toEqual({ human: 1 });
});

test("an externally owned thread resumes only after a verified release", async () => {
  const s = setup();
  s.owned.add("report");
  await s.deliver(signed(received("held")));
  await s.drain();
  expect(s.db.query("SELECT human FROM tickets").get()).toEqual({ human: 2 });
  expect(s.attempts).toHaveLength(0);
  s.owned.clear();
  await s.agent.releaseReviewed();
  await Bun.sleep(5);
  await s.deliver(signed(received("new")));
  await s.drain();
  expect(s.attempts[0]).toStartWith("reply-");
});
