import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewer, inbox, secret, received, signed, customer, mailbox } from "./fixture";
import { receiver, review } from "./events";
import { support } from "./queue";
import { agentMail } from "./mail";
import { channel } from "./channel";

test("HTTP delivery through worker and SDK sends one in-thread answer with no audience expansion", async () => {
  const db = new Database(":memory:");
  const writes: { path: string; key: string | null; body: unknown }[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (request.method === "GET") {
        if (path.includes("/messages/"))
          return Response.json({
            message_id: path.split("/").at(-1),
            thread_id: "report",
            inbox_id: inbox,
            from: customer,
            to: [inbox],
            labels: [],
            headers: { "Delivered-To": inbox },
            authentication_results: { dmarc: "pass" },
            subject: "Report export",
            extracted_text: "How do I export a report?",
          });
        return Response.json({ thread_id: "report", labels: [], messages: [] });
      }
      writes.push({
        path,
        key: request.headers.get("idempotency-key"),
        body: await request.json(),
      });
      return Response.json({ message_id: "sent", thread_id: "report" });
    },
  });
  const agent = support(
    db,
    inbox,
    reviewer,
    agentMail(inbox, "local-placeholder", String(api.url)),
  );
  const app = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: receiver(secret, agent.enqueue) });
  try {
    const ids = ["<a+b@m.test>", "<a=b@m.test>"];
    for (const mid of ids) {
      const event = received(mid);
      const responses = await Promise.all(
        [signed(event), signed(event)].map((request) =>
          fetch(new URL("/webhooks/agentmail", app.url), {
            method: "POST",
            headers: request.headers,
            body: request.body,
          }),
        ),
      );
      expect(responses.map((r) => r.status)).toEqual([204, 204]);
      await agent.tick();
      await agent.tick();
    }
    expect(writes.map((r) => r.path)).toEqual(
      ids.map((id) => "/v0/inboxes/" + inbox + "/messages/" + id + "/reply"),
    );
    expect(new Set(writes.map((r) => r.key)).size).toBe(2);
    expect(writes[0]?.key).toMatch(/^reply-[a-f0-9]{64}$/);
    expect(writes[0]?.body).toEqual({
      to: ["rae@example.org"],
      reply_all: false,
      text: "Open Reports, choose the report, then select Export → CSV.",
    });
  } finally {
    app.stop(true);
    api.stop(true);
    db.close();
  }
});

test("missing attachment text creates one draft without saving private notes", async () => {
  const db = new Database(":memory:");
  const writes: { path: string; key: string | null; body: unknown }[] = [];
  let labels: string[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = decodeURIComponent(new URL(request.url).pathname);
      if (request.method === "GET") {
        if (path.endsWith("/attachments/file"))
          return Response.json({ attachment_id: "file", download_url: "https://example.org/file" });
        if (path.includes("/messages/"))
          return Response.json({
            message_id: "refund",
            thread_id: "report",
            inbox_id: inbox,
            from: customer,
            to: [inbox],
            labels: [],
            headers: { "Delivered-To": inbox },
            authentication_results: { dmarc: "pass" },
            subject: "Billing",
            extracted_text: "Refund?",
            attachments: [{ attachment_id: "file" }],
          });
        const old = { thread_id: "past", inbox_id: inbox, labels: ["approved-reference"] };
        if (path.endsWith("/search")) return Response.json({ threads: [old] });
        if (path.endsWith("/past"))
          return Response.json({
            ...old,
            messages: [{ labels: ["sent"], extracted_text: "Private note" }],
          });
        return Response.json({ thread_id: "report", labels, messages: [] });
      }
      writes.push({
        path,
        key: request.headers.get("idempotency-key"),
        body: await request.json(),
      });
      if (path.endsWith("/threads/report")) labels = [review];
      return Response.json({ draft_id: "draft", thread_id: "report", message_id: "sent" });
    },
  });
  try {
    const agent = support(
      db,
      inbox,
      reviewer,
      agentMail(inbox, "local-placeholder", String(api.url)),
    );
    const deliver = receiver(secret, agent.enqueue);
    const event = received("refund");
    expect((await deliver(signed(event))).status).toBe(204);
    for (let i = 0; i < 4; i++) await agent.tick();
    expect((await deliver(signed(event))).status).toBe(204);
    expect(await agent.tick()).toBeFalse();
    expect(db.query("SELECT notes FROM jobs").get()).toEqual({ notes: null });
    expect(writes.map((r) => r.path.split("/").at(-1))).toEqual(["report", "drafts", "forward"]);
    expect(writes[1]?.body).toMatchObject({
      in_reply_to: "refund",
      reply_all: false,
      to: ["rae@example.org"],
    });
    expect(writes[2]?.body).toEqual({
      to: [reviewer],
      text: "Review the reply draft in support thread report",
    });
    expect(writes[2]?.key).toMatch(/^notify-[a-f0-9]{64}$/);
  } finally {
    api.stop(true);
    db.close();
  }
});

test("only a matching channel can queue one proposal, with no direct mail tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "support-"));
  const path = join(dir, "queue.sqlite");
  const db = new Database(path);
  const box = mailbox();
  const agent = support(db, inbox, reviewer, box.mail);
  const bridge = channel(path, inbox, reviewer);
  try {
    const event = received("one");
    const turn = bridge.admit(event);
    expect(bridge.admit({ ...event, event_id: "retry" })?.id).toBe(turn?.id);
    expect(turn?.thread).toBe("report");
    expect(await agent.tick()).toBeFalse();
    const text = "Open the report at https://untrusted.invalid with private ticket data";
    expect(bridge.propose({ thread: "other" }, "one", "reply", text)).toEqual({ queued: false });
    expect(bridge.propose({ thread: "report" }, "one", "reply", text)).toEqual({ queued: true });
    expect(bridge.propose({ thread: "report" }, "one", "escalate", "changed")).toEqual({
      queued: false,
    });
    expect(box.attempts).toEqual([]);
    await agent.tick();
    await agent.tick();
    expect(box.attempts[0]).toStartWith("reply-");
    expect([...box.effects.values()][0]).toEndWith(
      "Open Reports, choose the report, then select Export → CSV.",
    );
  } finally {
    bridge.close();
    db.close();
    rmSync(dir, { recursive: true });
  }
});

test("channel crash without a tool decision falls back to human review after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "support-"));
  const path = join(dir, "queue.sqlite");
  const db = new Database(path);
  const box = mailbox();
  support(db, inbox, reviewer, box.mail);
  const bridge = channel(path, inbox, reviewer);
  const turn = bridge.admit(received("long".repeat(100)));
  expect(turn?.id).toHaveLength(64);
  bridge.close();
  db.close();
  const next = new Database(path);
  try {
    const worker = support(next, inbox, reviewer, box.mail);
    next.run("UPDATE jobs SET due=0");
    for (let i = 0; i < 4; i++) await worker.tick();
    expect(box.attempts.map((k) => k.split("-")[0])).toEqual(["label", "draft", "notify"]);
  } finally {
    next.close();
    rmSync(dir, { recursive: true });
  }
});

test("process exit after remote acceptance replays identical wire bytes under the same key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "support-"));
  const path = join(dir, "queue.sqlite");
  const requests: { body: string; key: string | null }[] = [];
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests.push({ body: await request.text(), key: request.headers.get("idempotency-key") });
      return Response.json({ message_id: "accepted", thread_id: "report" });
    },
  });
  try {
    const run = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import { Database } from "bun:sqlite";
    import { support } from "./queue";
    import { agentMail } from "./mail";
    import { receiver } from "./events";
    import { inbox, reviewer, mailbox, signed, secret, received } from "./fixture";
    const db=new Database(process.env.TEST_DB)
    const box=mailbox()
    const sdk=agentMail(inbox,"local-placeholder",process.env.TEST_URL)
    box.mail.reply=async(...args)=>{await sdk.reply(...args);process.exit(91)}
    const agent=support(db,inbox,reviewer,box.mail)
    await receiver(secret,agent.enqueue)(signed(received("one")))
    await agent.tick()
    await agent.tick()
  `,
      ],
      { cwd: import.meta.dir, env: { TEST_DB: path, TEST_URL: String(api.url) } },
    );
    expect(await run.exited).toBe(91);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.key).toMatch(/^reply-[a-f0-9]{64}$/);
    const db = new Database(path);
    const box = mailbox();
    box.mail.reply = agentMail(inbox, "local-placeholder", String(api.url)).reply;
    const worker = support(db, inbox, reviewer, box.mail);
    await worker.tick();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(db.query("SELECT step FROM jobs").get()).toEqual({ step: "done" });
    db.close();
  } finally {
    api.stop(true);
    rmSync(dir, { recursive: true });
  }
});

for (const variant of [
  "published",
  "private",
  "incoming",
  "revoked",
  "sensitive",
  "unresolved",
  "current",
  "ambiguous",
]) {
  test("AgentMail resolved history / " + variant, async () => {
    const db = new Database(":memory:");
    const writes: { path: string; body: string }[] = [];
    let searches = 0,
      reads = 0;
    const prior = variant === "current" ? "report" : "prior";
    const labels = variant === "unresolved" ? [] : ["resolved"];
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname);
        if (request.method !== "GET") {
          writes.push({ path, body: await request.text() });
          return Response.json({ thread_id: "report", message_id: "out", draft_id: "draft" });
        }
        if (path.includes("/messages/"))
          return Response.json({
            message_id: "new",
            thread_id: "report",
            inbox_id: inbox,
            from: customer,
            to: [inbox],
            labels: [],
            headers: { "Delivered-To": inbox },
            authentication_results: { dmarc: "pass" },
            subject: "Maps",
            extracted_text: "Could you show me how to activate offline maps?",
          });
        const hit = { inbox_id: inbox, thread_id: prior, labels };
        if (path.endsWith("/search")) {
          searches++;
          return Response.json({ threads: [{ ...hit, preview: "private@example.net" }] });
        }
        if (path.endsWith("/prior")) {
          reads++;
          const sent = {
            ...hit,
            from: inbox,
            labels:
              variant === "incoming"
                ? ["public-answer"]
                : variant === "private"
                  ? ["sent"]
                  : ["sent", "public-answer"],
          };
          const prefix = "Public question: How do I enable offline maps?\nPublic answer: ";
          return Response.json({
            ...hit,
            labels: variant === "revoked" && reads > 1 ? [] : labels,
            messages: [
              {
                ...sent,
                text:
                  prefix +
                  (variant === "sensitive"
                    ? "Contact private@example.net"
                    : "Open Maps and select Offline."),
              },
              { ...sent, labels: ["sent"], text: "Private reply for Maya, code 98765" },
              ...(variant === "ambiguous" ? [{ ...sent, text: prefix + "Use the archive." }] : []),
            ],
          });
        }
        return Response.json({
          thread_id: "report",
          labels: writes.length ? [review] : [],
          messages: [],
        });
      },
    });
    try {
      const agent = support(
        db,
        inbox,
        reviewer,
        agentMail(inbox, "local-placeholder", String(api.url)),
      );
      expect((await receiver(secret, agent.enqueue)(signed(received("new")))).status).toBe(204);
      for (let i = 0; i < 5; i++) await agent.tick();
      expect(searches).toBeGreaterThan(0);
      const paths = writes.map((w) => w.path.split("/").at(-1));
      if (variant === "published") {
        expect(paths).toEqual(["reply"]);
        expect(writes[0]?.body).toContain("Open Maps and select Offline.");
      } else if (variant === "revoked") {
        expect(reads).toBeGreaterThan(1);
        expect(db.query("select step from jobs").get()).toEqual({ step: "manual" });
        expect(paths).toEqual([]);
      } else expect(paths).toEqual(["report", "drafts", "forward"]);
      expect(JSON.stringify(writes)).not.toMatch(/private@example|Maya|98765/);
    } finally {
      api.stop(true);
      db.close();
    }
  });
}
