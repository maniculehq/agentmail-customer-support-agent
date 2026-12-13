import { Database } from "bun:sqlite";
import { AgentMailClient } from "agentmail";
import { z } from "zod";
import { receiver, review } from "./events";
import { support } from "./queue";

const env = z
  .object({
    AGENTMAIL_API_KEY: z.string().min(1),
    AGENTMAIL_WEBHOOK_SECRET: z.string().min(1),
    SUPPORT_INBOX: z.email().toLowerCase(),
    REVIEWER_EMAIL: z.email().toLowerCase(),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  })
  .parse(Bun.env);
const inbox = env.SUPPORT_INBOX;
const { messages, threads, drafts } = new AgentMailClient({
  apiKey: env.AGENTMAIL_API_KEY,
  maxRetries: 0,
  timeoutInSeconds: 15,
}).inboxes;
const db = new Database(Bun.fileURLToPath(new URL("./support.sqlite", import.meta.url)));
const agent = support(db, inbox, env.REVIEWER_EMAIL, {
  get: (mid) => messages.get(inbox, mid),
  labels: async (thread) => (await threads.get(inbox, thread)).labels,
  reply: (mid, to, text, key) =>
    messages.reply(inbox, mid, { to: [to], replyAll: false, text }, { idempotencyKey: key }),
  label: (thread) => threads.update(inbox, thread, { addLabels: [review] }),
  draft: (mid, to, text, key) =>
    drafts.create(inbox, {
      inReplyTo: mid,
      to: [to],
      replyAll: false,
      text,
      clientId: key,
      labels: [key],
    }),
  hasDraft: async (mid, key) => {
    const page = await drafts.list(inbox, { labels: [key] });
    const item = page.drafts[0];
    if (!item || page.nextPageToken || page.drafts.length !== 1) return false;
    const draft = await drafts.get(inbox, item.draftId);
    return draft.clientId === key && draft.inReplyTo === mid;
  },
  notify: (to, text, key) =>
    messages.send(
      inbox,
      { to: [to], subject: "Support draft ready", text },
      { idempotencyKey: key },
    ),
});

const [command, thread] = Bun.argv.slice(2);
if (command === "resume" && thread) {
  await agent.resume(thread);
} else if (command === "status") {
  console.table(
    db
      .query("SELECT thread,step,held_step,id,started,due,failures FROM jobs WHERE step!='done'")
      .all(),
  );
  console.table(db.query("SELECT thread,replies FROM tickets WHERE human=1").all());
} else if (!command) {
  Bun.serve({
    hostname: "127.0.0.1",
    port: env.PORT,
    fetch: receiver(env.AGENTMAIL_WEBHOOK_SECRET, agent.enqueue),
  });
  console.log("Listening on localhost", env.PORT);
  while (true) {
    if (!(await agent.tick())) await Bun.sleep(500);
  }
} else {
  throw Error("Expected status or resume THREAD_ID");
}
