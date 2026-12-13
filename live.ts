import { Database } from "bun:sqlite";
import { agentMail } from "./mail";
import { z } from "zod";
import { receiver } from "./events";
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
const [command, thread] = Bun.argv.slice(2);
const path =
  process.env.SUPPORT_DB || Bun.fileURLToPath(new URL("./support.sqlite", import.meta.url));
const db = new Database(path);
// A separate SQLite file locks the worker lifetime without blocking channel writes.
const lock = new Database(path + ".worker.sqlite");
if (command !== "status") lock.exec("BEGIN EXCLUSIVE");
process.on("exit", () => lock.close());
const agent = support(db, inbox, env.REVIEWER_EMAIL, agentMail(inbox, env.AGENTMAIL_API_KEY));

if (command === "resume" && thread) {
  await agent.resume(thread);
} else if (command === "status") {
  console.table(
    db
      .query(
        "SELECT thread,step,held_step,notes,id,started,due,failures FROM jobs WHERE step!='done' OR notes IS NOT NULL",
      )
      .all(),
  );
  console.table(db.query("SELECT thread,replies FROM tickets WHERE human!=0").all());
} else if (!command || command === "worker") {
  if (!command)
    Bun.serve({
      hostname: "127.0.0.1",
      port: env.PORT,
      fetch: receiver(env.AGENTMAIL_WEBHOOK_SECRET, agent.enqueue),
    });
  console.log(command ? "Worker started" : "Listening on localhost " + env.PORT);
  let nextReview = 0;
  while (true) {
    if (Date.now() >= nextReview) {
      await agent.releaseReviewed();
      nextReview = Date.now() + 5000;
    }
    if (!(await agent.tick())) await Bun.sleep(500);
  }
} else {
  throw Error("Expected status or resume THREAD_ID");
}
