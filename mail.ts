import { review } from "./events";
import { AgentMailClient } from "agentmail";
import type { Mail } from "./queue";

export function agentMail(inbox: string, apiKey: string, baseUrl?: string): Mail {
  const { messages, threads, drafts } = new AgentMailClient({
    apiKey,
    baseUrl,
    maxRetries: 0,
    timeoutInSeconds: 15,
  }).inboxes;
  return {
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
    notify: (mid, to, text, key) =>
      messages.forward(inbox, mid, { to: [to], text }, { idempotencyKey: key }),
    async research(message) {
      const notes = await attachmentText(messages, inbox, message);
      const q = message.extractedText.trim().slice(0, 120);
      if (q) {
        const hits = await threads.search(inbox, { q, limit: 5 });
        const hit = hits.threads.find(
          (t) =>
            t.inboxId === inbox &&
            t.threadId !== message.threadId &&
            t.labels.includes("approved-reference"),
        );
        if (hit) {
          const past = await threads.get(inbox, hit.threadId);
          if (
            past.inboxId === inbox &&
            past.threadId === hit.threadId &&
            past.labels.includes("approved-reference")
          ) {
            const response = past.messages.findLast(
              (m) => m.labels.includes("sent") && m.extractedText,
            );
            if (response?.extractedText) notes.push(response.extractedText.slice(0, 2000));
          }
        }
      }
      return notes;
    },
  };
}

// Used by both the custom channel and standalone worker.
export async function attachmentText(
  messages: AgentMailClient["inboxes"]["messages"],
  inbox: string,
  message: { messageId: string; attachments: { attachmentId: string }[] },
) {
  const notes: string[] = [];
  for (const item of message.attachments.slice(0, 3)) {
    const attachment = await messages.getAttachment(inbox, message.messageId, item.attachmentId);
    if (!attachment.textUrl) continue;
    const url = new URL(attachment.textUrl);
    if (url.protocol !== "https:") continue;
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (response.ok && response.body) {
      const reader = response.body.getReader();
      try {
        const { value } = await reader.read();
        if (value) notes.push(new TextDecoder().decode(value.slice(0, 2000)));
      } finally {
        await reader.cancel();
      }
    }
  }

  return notes;
}
