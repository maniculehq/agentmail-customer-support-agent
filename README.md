# Customer support with AgentMail and Bun

A small TypeScript worker that answers two public questions about report exports. It uses a help article and a sanitized resolution from a previous ticket. For everything else it opens one unsent reply draft, labels the thread and emails a reviewer. No model, account access or draft approval endpoint.

## Try it without credentials

Install [Bun](https://bun.sh/) 1.4.0 or newer.

```sh
git clone https://github.com/maniculehq/agentmail-customer-support-agent
cd agentmail-customer-support-agent
bun install --frozen-lockfile
bun run demo
```

Rae asks how to export a report, then why the CSV is empty. The second answer comes from ticket #42. A refund request goes to a person. Rae's fourth message gets no bot reply. Each event arrives twice with different Svix delivery IDs. Expect two replies, one label, one draft and one reviewer notification. The demo signs its own requests, uses in-memory SQLite and substitutes a local mailbox for AgentMail. It never reads API credentials or sends mail.

Change the questions in [demo.ts](demo.ts). A third **known** question still goes to review. Edit [answers.ts](answers.ts) to add approved, public answers. The subject must be `Report export` (optionally prefixed with `Re:`). The entire extracted question must match after trimming and lowercasing. Missing text, extra requests and attachments go to a person. This intentionally trades coverage for predictable behavior. The standalone app needs no Eve runtime. In live mode it also reads the Markdown fixture in `docs/export.md`, searches prior threads labeled `approved-reference` and reads short text samples from up to three attachments for reviewer context only. Inspect these private notes with `bun live.ts status`.

## Connect a dedicated inbox

**Live mode sends email.** Start with a test inbox and a separate reviewer you control.

1. In the [AgentMail Console](https://console.agentmail.to), create an inbox and an API key with access to read messages and threads, update thread labels, create/list/read drafts, search threads, read attachments and forward/reply. Copy `.env.example` to `.env`. Set `AGENTMAIL_API_KEY`, `SUPPORT_INBOX` (the exact lowercase inbox address) and `REVIEWER_EMAIL` (a fixed, different mailbox).
2. Route HTTPS POST requests at `/webhooks/agentmail` to `127.0.0.1:3000` on one persistent host. Preserve the raw bytes and Svix headers. Set `PORT` if needed. Limit access to that path and cap request sizes at your proxy.
3. Register an [AgentMail webhook](https://docs.agentmail.to/webhooks) at that HTTPS URL, scoped to this inbox and exactly `message.received`, `message.bounced`, `message.complained`. Save its signing secret as `AGENTMAIL_WEBHOOK_SECRET`. Protect the environment file and database directory. Start with `bun run start` under a process supervisor.
4. Use the subject and first question above from a DMARC-passing mailbox. Inspect the thread, then ask about a refund in the same thread. Check the label, the unsent draft and the reviewer forward containing the original message and thread ID. Monitor `bun live.ts status` even if no alert arrives.

[events.ts](events.ts) verifies the raw signature before JSON parsing. Zod checks the webhook and fetched message. The worker checks fresh message and thread state before writes. It requires a simple sender, matching message, thread, inbox, From and single To, available headers and DMARC pass. It pins the first eligible sender per thread. CC, BCC, Reply-To, **any** Auto-Submitted header, spam, unauthenticated, blocked, sent, self and reviewer mail are excluded. Bounces and complaints suppress listed addresses across threads, including the reviewer, permanently in this database. Monitor skipped mail separately. This conservative policy may exclude legitimate customers.

## Take over and release a thread

A handoff freezes automation locally before the worker adds `needs-human-review`. A label already present also stops automated replies. In the Console, review the latest thread and recipients, edit and send the draft yourself or discard it. Check for bounces and complaints before any manual send. No customer email can approve a draft or reset the budget.

To resume, stop the worker, check `bun live.ts status` and reconcile outstanding effects first. Remove the label in AgentMail. Run `bun live.ts resume THREAD_ID` with the real thread ID and restart with `bun run start`. Release requires local human ownership, a cleared label and no unfinished write steps. It resets the two-reply allowance, discards queued backlog and ignores delayed messages timestamped at or before release. Never release a thread with unresolved drafts. Removing a label alone can't restart a local handoff.

## Delivery and recovery contract

- **Ingress.** A 204 follows the SQLite transaction. Received mail is unique by SHA-256 of the inbox and message ID, independent of delivery ID. Feedback inserts suppressions synchronously. Invalid signatures get 401, invalid events 400, wrong inbox 403 and storage failures 503. Monitor failed deliveries and arrange redelivery through the provider after fixing the cause. A lost acknowledgment is safe to replay.
- **Worker.** [queue.ts](queue.ts) processes one step at a time, oldest unfinished job per thread in arrival order. The decision and budget reservation commit together. A reserved reply consumes a slot even if its outcome is unknown. Each external write records its start first. Exceptions schedule a check after 30 seconds. Ten consecutive failures in a step require manual intervention.
- **Sends.** [mail.ts](mail.ts) disables SDK retries. Reply and notification use distinct, stable operation keys and the same request on retry. Retry only inside 23 hours of the first attempt, assuming AgentMail honors its [24-hour idempotency window](https://docs.agentmail.to/knowledge-base/threaded-conversations) and the clock is accurate. Keep the account, configuration, request formats and database unchanged while jobs are pending. Acceptance doesn't guarantee delivery.
- **Escalation.** Recover a label by reading the thread. Recover a draft by its operation label, client ID and parent message. If a started write can't be confirmed, stop for review instead of recreating it. Even a crash just before transmission can need manual reconciliation. The notification forwards the original customer message. Configure only an authorized internal reviewer.
- **Manual work.** Monitor status for retries, skipped messages and `manual` rows. Use `held_step` and the job ID (joined with a hyphen) to identify the operation. Check the Console, sent mail, drafts and provider logs before completing missing work by hand. Never blindly resend or delete rows. Manual entries remain for audit after release. Receipt of a complaint or a label change cannot cancel a network request already dispatched. Coordinate human changes with the worker stopped.
- **Scope.** One process, inbox and persistent local disk. No serverless replicas or concurrent workers. Protect and back up `support.sqlite` with SQLite-aware tools. It retains message metadata, headers, proposed text and suppressions indefinitely. Plan access controls and retention before using real mail. Losing or rolling back the database loses deduplication, ownership and budgets. A restored copy needs reconciliation before starting.

## Checks

`bun run typecheck` checks TypeScript. GitHub Actions runs this, `bun test` and the offline demo. The tests use temporary SQLite files, signed requests and a simulated external provider, including crashes between provider acceptance and local completion.
