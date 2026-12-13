import { Webhook } from "svix";
import { randomBytes } from "node:crypto";
import { review } from "./events";
import type { Mail } from "./queue";

export const inbox = "help@example.com";
export const reviewer = "team@example.com";
export const secret = "whsec_" + randomBytes(32).toString("base64");
export const customer = "Rae <rae@example.org>";

export function received(id: string, thread = "report") {
  return {
    type: "event",
    event_id: "event-" + id,
    event_type: "message.received",
    message: {
      inbox_id: inbox,
      thread_id: thread,
      message_id: id,
      timestamp: new Date().toISOString(),
      from: customer,
      to: [inbox],
    },
  };
}

export function signed(event: unknown) {
  const body = JSON.stringify(event);
  const now = new Date();
  const id = crypto.randomUUID();
  return new Request("https://example.com/webhooks/agentmail", {
    method: "POST",
    body,
    headers: {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
      "svix-signature": new Webhook(secret).sign(id, now, body),
    },
  });
}

export function mailbox() {
  const effects = new Map<string, string>();
  const attempts: string[] = [];
  const owned = new Set<string>();
  const message = {
    from: customer,
    to: [inbox],
    inboxId: inbox,
    threadId: "report",
    subject: "Report export",
    extractedText: "How do I export a report?",
    labels: [],
    headers: {},
    authenticationResults: { dmarc: "pass" },
  };
  const mail: Mail = {
    clear: async () => true,
    history: async () => [
      {
        question: "Why is my export empty?",
        answer: "Clear the date filter and export again. A CSV includes only visible rows.",
        source: "Resolved ticket",
        topic: "export",
        aliases: [],
      },
    ],
    get: async (mid) => ({ ...message, messageId: mid }),
    labels: async (thread) => (owned.has(thread) ? [review] : []),
    reply: async (mid, to, text, key) => {
      attempts.push(key);
      effects.set(key, `Reply to ${to} on ${mid} · ${text}`);
    },
    label: async (thread) => {
      attempts.push("label");
      owned.add(thread);
      effects.set(thread, "Label · " + review);
    },
    draft: async (mid, to, text, key) => {
      attempts.push(key);
      effects.set(key, `Unsent draft for ${to} on ${mid} · ${text}`);
    },
    hasDraft: async (_, key) => effects.has(key),
    notify: async (mid, to, text, key) => {
      attempts.push(key);
      effects.set(key, `Forward ${mid} to ${to} · ${text}`);
    },
  };
  return { effects, attempts, owned, message, mail };
}
