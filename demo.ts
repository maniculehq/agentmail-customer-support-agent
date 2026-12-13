import { Database } from "bun:sqlite";
import { inbox, mailbox, received, reviewer, secret, signed } from "./fixture";
import { receiver } from "./events";
import { support } from "./queue";

const box = mailbox();
const db = new Database(":memory:");
const agent = support(db, inbox, reviewer, box.mail);
const deliver = receiver(secret, agent.enqueue);
const questions = [
  "Could you show me how to download my reports?",
  "Why is it blank?",
  "Can you refund my subscription?",
  "Is someone there?",
];
for (const [index, question] of questions.entries()) {
  box.message.extractedText = question;
  console.log("\nRae ·", question);
  const event = received("message-" + index);
  const before = box.effects.size;
  for (const response of await Promise.all([deliver(signed(event)), deliver(signed(event))])) {
    if (!response.ok) throw Error("Webhook rejected " + response.status);
  }
  while (await agent.tick()) {}
  const added = [...box.effects.values()].slice(before);
  console.log(added.join("\n") || "Human owns this thread. No automated action.");
}
console.table(db.query("SELECT step, count(*) AS messages FROM jobs GROUP BY step").all());
