# Customer support with AgentMail and Bun

This TypeScript worker replies in-thread from public Markdown articles and reviewed resolutions in AgentMail. When it cannot substantiate an answer or has already replied twice, it saves an editable draft, labels the thread and forwards the customer's message to an internal reviewer. The standalone app uses no model.

## Try it without credentials

Install [Bun](https://bun.sh/) 1.4.0 or newer.

```sh
git clone https://github.com/maniculehq/agentmail-customer-support-agent
cd agentmail-customer-support-agent
bun install --frozen-lockfile
bun run demo
```

Rae asks how to export a report, then why the CSV is empty. The second question says “it”. The worker remembers the topic and finds the answer in a simulated resolved ticket. A refund request goes to a person. Rae's fourth message gets no bot reply. Each event arrives twice with different Svix delivery IDs. Expect two replies, one label, one draft and one reviewer notification. The demo signs its own requests, uses in-memory SQLite and substitutes a local mailbox for AgentMail. It never reads API credentials or sends mail.

Try “Could you show me how to activate email alerts?” in [demo.ts](demo.ts). Then change the follow-up to “What about turning them off?”. Try a third known question to see the two-reply limit.

## Publish help articles

Put only approved public Markdown in [docs/](docs/) or set `SUPPORT_DOCS` to an absolute directory. The worker rereads nested `.md` files at decision time and before sending. Each level 1–3 heading with a body is a question. Place optional metadata between the heading and answer. A source URL must be public HTTPS. For example, [webhooks.md](docs/webhooks.md) contains this entry.

```md
## Where are the webhook docs?
Also: How do I set up webhooks?
Source: https://docs.agentmail.to/webhooks

Open Webhooks in the Console, add your HTTPS endpoint and choose which events to receive.
```

Use multiple `Also:` lines for alternative questions. Use `Topic: email notifications` to resolve pronouns in the next turn. Write concise answers of at most 2,000 characters including links. Links from the article travel with the reply.

[answers.ts](answers.ts) normalizes word order, common synonyms, plurals and polite filler. At least two meaningful terms must match, with no unsupported terms. This handles common English paraphrases, not arbitrary language. Give different actions distinct words. Conflicting matches, extra questions, money or account requests, recognized signs of frustration, and missing evidence go to review. These checks cannot reliably detect every sentiment or subtle distinction. Test your content before enabling sends.

## Reuse a resolved conversation

When Markdown has no match, the worker searches the support inbox for two significant terms. It checks up to four resolved threads per term among the first ten results, excluding the current thread. Keep every customer-specific message private. Label the thread `resolved`. To make an answer reusable, explicitly label only a reviewed, public **sent message** from the support inbox `public-answer`. Its entire plain-text body must follow this format without signatures, quoted mail or additional details.

```text
Public question: How do I enable offline maps?
Public answer: Open Maps and select Offline.
```

This is an explicit publishing decision. Never apply that label to a message with names or private information. The worker also rejects common identifiers, numbers, URLs and contact details. These filters cannot detect every name. Only the approved answer is sent. Private replies, customer messages, search previews and thread IDs are never copied into it. Removing the publishing label revokes the source on the next read.

For attachments, the worker reads only AgentMail's extracted text, up to three files of 8 KiB each. “Please see attached” can accompany a question in a file. A missing extraction, oversized file or conflicting request goes to review. Attachments and incoming messages can supply questions only.

In the optional cookbook channel, both processes use the same `SUPPORT_DOCS` and `SUPPORT_DB`. Start `bun live.ts worker` before the channel. A tool may request a reply or escalation. The worker sends only its own independently confirmed source wording, including the source link. A missing decision after two minutes goes to review.

## Connect a dedicated inbox

**Live mode sends email.** Start with a test inbox and a separate reviewer you control.

1. In the [AgentMail Console](https://console.agentmail.to), create an inbox and an API key with access to read messages and threads, update thread labels, create/list/read drafts, search threads, read attachments and forward/reply. Copy `.env.example` to `.env`. Set `AGENTMAIL_API_KEY`, `SUPPORT_INBOX` (the exact lowercase inbox address) and `REVIEWER_EMAIL` (a fixed, different mailbox).
2. Route HTTPS POST requests at `/webhooks/agentmail` to `127.0.0.1:3000` on one persistent host. Preserve the raw bytes and Svix headers. Set `PORT` if needed. Limit access to that path and cap request sizes at your proxy.
3. Register an [AgentMail webhook](https://docs.agentmail.to/webhooks) at that HTTPS URL, scoped to this inbox and exactly `message.received`, `message.bounced`, `message.complained`. Save its signing secret as `AGENTMAIL_WEBHOOK_SECRET`. Protect the environment file and database directory. Start with `bun run start` under a process supervisor.
4. Send “How do I set up webhooks?” with a neutral subject from a DMARC-passing mailbox. Inspect the thread, then ask about a refund in the same thread. Check the label, the unsent draft and the reviewer forward containing the original message and thread ID. Monitor `bun live.ts status` even if no alert arrives.

[events.ts](events.ts) verifies the raw signature before JSON parsing. Zod checks the webhook and fetched message. The worker checks fresh message and thread state before writes. It requires a simple sender, matching message, thread, inbox, From and single To, available headers and DMARC pass. It pins the first eligible sender per thread. CC, BCC, Reply-To, **any** Auto-Submitted header, spam, unauthenticated, blocked, sent, self and reviewer mail are excluded. Bounces and complaints suppress listed addresses across threads, including the reviewer, permanently in this database. Monitor skipped mail separately. This conservative policy may exclude legitimate customers.

## Take over and release a thread

A handoff freezes automation locally before the worker adds `needs-human-review`. A label already present also stops automated replies. In the Console, review the latest thread and recipients, edit and send the draft yourself or discard it. Check for bounces and complaints before any manual send. No customer email can approve a draft or reset the budget.

For a completed handoff, send or discard the draft and remove the review label. Keep the worker running. It checks for release about every five seconds between jobs, verifies that no reply or forward draft remains in the thread, then resets the budget and topic. Use `bun live.ts status` to confirm release before sending new questions. Messages that arrived during review or before the worker confirmed release remain with the person. They are never replayed.

An ambiguous write or failed verification stays on hold. For a manual case, stop the worker, reconcile every outstanding effect, resolve drafts and remove the label. Run `bun live.ts resume THREAD_ID` using the actual ID and restart the worker. Unfinished writes prevent release.

## Delivery and recovery contract

- **Ingress.** A 204 follows the SQLite transaction. Received mail is unique by SHA-256 of the inbox and message ID, independent of delivery ID. Feedback inserts suppressions synchronously. Invalid signatures get 401, invalid events 400, wrong inbox 403 and storage failures 503. Monitor failed deliveries and arrange redelivery through the provider after fixing the cause. A lost acknowledgment is safe to replay.
- **Worker.** [queue.ts](queue.ts) processes one step at a time, oldest unfinished job per thread in arrival order. The decision and budget reservation commit together. A reserved reply consumes a slot even if its outcome is unknown. Each external write records its start first. Exceptions schedule a check after 30 seconds. Ten consecutive failures in a step require manual intervention.
- **Sends.** [mail.ts](mail.ts) disables SDK retries. Reply and notification use distinct, stable operation keys and the same request on retry. Retry only inside 23 hours of the first attempt, assuming AgentMail honors its [24-hour idempotency window](https://docs.agentmail.to/knowledge-base/threaded-conversations) and the clock is accurate. Keep the account, configuration, request formats and database unchanged while jobs are pending. Acceptance doesn't guarantee delivery.
- **Escalation.** Recover a label by reading the thread. Recover a draft by its operation label, client ID and parent message. If a started write can't be confirmed, stop for review instead of recreating it. Even a crash just before transmission can need manual reconciliation. The notification forwards the original customer message. Configure only an authorized internal reviewer.
- **Manual work.** Monitor status for retries, skipped messages and `manual` rows. Use `held_step` and the job ID (joined with a hyphen) to identify the operation. Check the Console, sent mail, drafts and provider logs before completing missing work by hand. Never blindly resend or delete rows. Manual entries remain for audit after release. Receipt of a complaint or a label change cannot cancel a network request already dispatched. Stop the worker before manually reconciling uncertain writes.
- **Scope.** One process, inbox and persistent local disk. No serverless replicas or concurrent workers. Protect and back up `support.sqlite` with SQLite-aware tools. It retains message metadata, headers, proposed text and suppressions indefinitely. Plan access controls and retention before using real mail. Losing or rolling back the database loses deduplication, ownership and budgets. A restored copy needs reconciliation before starting.

## Checks

`bun run typecheck` checks TypeScript. GitHub Actions runs this, `bun test` and the offline demo. The tests use temporary SQLite files, signed requests and a simulated external provider, including crashes between provider acceptance and local completion.
