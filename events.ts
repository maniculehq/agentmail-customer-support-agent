import { Webhook } from "svix";
import { z } from "zod";

const id = z.string().min(1).max(1024);
const envelope = z.object({ type: z.literal("event"), event_id: id });
const ids = z.object({ inbox_id: id, thread_id: id, message_id: id });
const address = z
  .string()
  .trim()
  .transform((value) => value.replace(/^([^<>,;\r\n]*)<([^<>]+)>$/, "$2"))
  .pipe(z.email());
const normalized = address.transform((value) => value.toLowerCase());
const recipients = z.array(normalized).min(1);

export const eventSchema = z.discriminatedUnion("event_type", [
  envelope.extend({
    event_type: z.literal("message.received"),
    message: ids.extend({
      timestamp: z.iso.datetime({ offset: true }),
      from: id,
      to: z.array(id),
      reply_to: z.array(id).default([]),
      cc: z.array(id).default([]),
      bcc: z.array(id).default([]),
      headers: z.record(z.string(), z.string()).optional(),
      labels: z.array(z.string()).default([]),
    }),
  }),
  envelope.extend({
    event_type: z.literal("message.bounced"),
    bounce: ids.extend({ recipients: z.array(z.object({ address: normalized })).min(1) }),
  }),
  envelope.extend({
    event_type: z.literal("message.complained"),
    complaint: ids.extend({ recipients }),
  }),
]);
export type Event = z.infer<typeof eventSchema>;

export const messageSchema = z.object({
  inboxId: id,
  messageId: id,
  threadId: id,
  from: id,
  to: z.array(id),
  replyTo: z.array(id).default([]),
  cc: z.array(id).default([]),
  bcc: z.array(id).default([]),
  labels: z.array(z.string()),
  headers: z.record(z.string(), z.string()).optional(),
  subject: z.string().default(""),
  extractedText: z.string().default(""),
  attachments: z.array(z.object({ attachmentId: id })).default([]),
  authenticationResults: z.object({ dmarc: z.string().optional() }).optional(),
});

export const review = "needs-human-review";

export function sender(
  event: Extract<Event, { event_type: "message.received" }>["message"],
  live: z.infer<typeof messageSchema>,
) {
  const from = address.safeParse(event.from);
  if (!from.success || !live.headers || live.authenticationResults?.dmarc !== "pass") return;
  if (
    event.inbox_id !== live.inboxId ||
    event.thread_id !== live.threadId ||
    event.message_id !== live.messageId ||
    event.from !== live.from ||
    event.to.length !== 1 ||
    live.to.length !== 1 ||
    event.to[0] !== live.to[0] ||
    address.safeParse(live.to[0]).data !== live.inboxId ||
    event.reply_to.length ||
    live.replyTo.length
  )
    return;
  for (const copy of [event, live]) {
    if (
      copy.cc.length ||
      copy.bcc.length ||
      copy.labels.some((label) => ["blocked", "spam", "unauthenticated", "sent"].includes(label)) ||
      Object.keys(copy.headers ?? {}).some((key) => /^(auto-submitted|reply-to)$/i.test(key.trim()))
    )
      return;
  }
  return from.data;
}

export function receiver(secret: string, enqueue: (event: Event) => boolean) {
  const verifier = new Webhook(secret);
  return async (request: Request) => {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/webhooks/agentmail")
      return new Response(null, { status: 404 });
    const payload = Buffer.from(await request.arrayBuffer());
    try {
      verifier.verify(payload, Object.fromEntries(request.headers));
    } catch {
      return new Response(null, { status: 401 });
    }
    let event: Event;
    try {
      event = eventSchema.parse(JSON.parse(payload.toString()));
    } catch {
      return new Response(null, { status: 400 });
    }
    try {
      return new Response(null, { status: enqueue(event) ? 204 : 403 });
    } catch {
      return new Response(null, { status: 503 });
    }
  };
}
