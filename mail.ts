import { review } from "./events";
import { AgentMailClient } from "agentmail";
import { terms, type Entry } from "./answers";
import type { Mail } from "./queue";

export function agentMail(inbox: string, apiKey?: string, baseUrl?: string): Mail {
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

    files: (message) => attachmentText(messages, inbox, message),
    async history(query, current) {
      const result: Entry[] = [];
      const visited = new Set([current]);
      const words = terms(query).sort((a, b) => b.length - a.length);
      for (const q of words.slice(0, 2)) {
        const hits = await threads.search(inbox, { q, limit: 10 });
        for (const hit of hits.threads
          .filter(
            (t) => t.inboxId === inbox && !visited.has(t.threadId) && t.labels.includes("resolved"),
          )
          .slice(0, 4)) {
          visited.add(hit.threadId);
          const past = await threads.get(inbox, hit.threadId);
          if (past.inboxId === inbox && past.threadId === hit.threadId)
            result.push(...publicAnswers(past));
        }
        if (result.length >= 8) break;
      }
      return result;
    },
    async clear(thread) {
      // Check all inbox drafts, including ones whose labels were edited in the Console.
      let pageToken: string | undefined;
      const ids = new Set<string>();
      do {
        const page = await threads.get(inbox, thread, { pageToken, limit: 100 });
        if (page.inboxId !== inbox || page.threadId !== thread || page.labels.includes(review))
          return false;
        for (const item of page.messages) ids.add(item.messageId);
        pageToken = page.nextPageToken;
      } while (pageToken);
      if (!ids.size) return false;
      do {
        const page = await drafts.list(inbox, { pageToken });
        if (
          page.drafts.some(
            (d) => (d.inReplyTo && ids.has(d.inReplyTo)) || (d.forwardOf && ids.has(d.forwardOf)),
          )
        )
          return false;
        pageToken = page.nextPageToken;
      } while (pageToken);
      return true;
    },
  };
}

// Only a deliberately published answer can cross ticket boundaries.
export function publicAnswers(
  ticket: Awaited<ReturnType<AgentMailClient["inboxes"]["threads"]["get"]>>,
): Entry[] {
  if (!ticket.labels.includes("resolved") || ticket.labels.includes(review)) return [];
  const published: Entry[] = [];
  for (const m of ticket.messages) {
    if (
      m.inboxId !== ticket.inboxId ||
      m.threadId !== ticket.threadId ||
      !m.labels.includes("sent") ||
      !m.labels.includes("public-answer") ||
      !(m.from === ticket.inboxId || m.from.endsWith(" <" + ticket.inboxId + ">"))
    )
      continue;
    const match = /^Public question: ([^\r\n]{1,180})\r?\nPublic answer: ([^\r\n]{1,600})$/.exec(
      m.text?.trim() ?? "",
    );
    const question = match?.[1],
      text = match?.[2];
    if (
      !question ||
      !text ||
      /[@<>#\d\/]|https?:|\b(?:token|private|secret|password|address|order|customer|email me)\b/i.test(
        question + " " + text,
      )
    )
      continue;
    published.push({ question, answer: text, topic: "", aliases: [], source: "Resolved ticket" });
  }
  return published;
}

// Used by both the custom channel and standalone worker.
export async function attachmentText(
  messages: AgentMailClient["inboxes"]["messages"],
  inbox: string,
  message: { messageId: string; attachments: { attachmentId: string }[] },
) {
  const notes: string[] = [];
  if (message.attachments.length > 3) throw Error("Too many attachments");
  for (const item of message.attachments) {
    const attachment = await messages.getAttachment(inbox, message.messageId, item.attachmentId);
    if (!attachment.textUrl) throw Error("Missing extraction");
    const url = new URL(attachment.textUrl);
    if (url.protocol !== "https:") throw Error("Invalid text URL");
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000) });
    if (!response.ok || !response.body) throw Error("Unavailable attachment");
    const reader = response.body.getReader();
    try {
      const bytes = new Uint8Array(8192);
      let length = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (length + value.byteLength > bytes.length) throw Error("Incomplete attachment");
        bytes.set(value, length);
        length += value.byteLength;
      }
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(0, length)).trim();
      if (!text) throw Error("Empty extraction");
      notes.push(text);
    } finally {
      await reader.cancel();
    }
  }

  return notes;
}
