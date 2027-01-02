# MakerKit Campaigns

![MakerKit Campaigns](../../docs/artwork/campaigns/campaigns-wide.svg)

Send a notice to a fixed audience through your own worker. A recipient can opt
out after the list freezes. A provider might accept a request and lose its
reply. Campaigns separates the recipients you may try again from the ones that
need investigation.

[Review and schedule](#review-and-schedule-a-campaign) · [Run a broadcast](#run-a-broadcast) · [Connect a worker](#connect-a-worker) · [Settle usage](#settle-usage) · [API reference](https://makerkit.dev/docs/stack/api/campaigns)

## Run a broadcast

**Source preview.** In a Stack checkout with Node.js 24.11 or later in the 24.x
line and the repository's pinned pnpm version, run the following commands.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/campaigns...' build
node libraries/campaigns/examples/broadcast.ts
```

The [example](examples/broadcast.ts) simulates four devices. The phone receives
the notice, the tablet opts out and the watch loses its response. Only the
kiosk, which explicitly refused the first request, receives a second attempt.
Three units count toward usage and one is released. No external calls are made.

Campaigns is an ESM library. The root helpers import `@makerkit/stack-kit`
for IDs, errors and retry policies. The optional PostgreSQL delivery path
uses [Messaging](../messaging/README.md) for provider submission and receipts.
Supply your own driver, trusted tenant context, access checks and recurring
worker. Use a single owner for each delivery.

## Review and schedule a campaign

Run `node libraries/campaigns/examples/review.ts` after the build above. The
[example](examples/review.ts) applies production migrations in PGlite. It
freezes an audience, commits a reservation boundary, catches a late opt-out
and reconciles an uncertain push notification using simulated evidence.

Use a PostgreSQL pool with [Stack Kit](../stack-kit/README.md). Run migrations
outside the request path. Give campaign delivery its own Messaging schema.
Only a campaign worker may process that schema, since a general Messaging
worker would bypass the campaign admission checks. Use a consistent schema
pair, provider account and limits across replicas. Before upgrading, drain
older workers, apply migrations through `0002_worker` and start the new workers.

<!-- snippet:preamble -->

```ts
import { campaignMessaging, defaultMessagingSchema } from "@makerkit/campaigns/messaging";
import { migrations } from "@makerkit/campaigns/postgres";
import { migrations as messaging } from "@makerkit/messaging/postgres";
import { migrate, type TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const executor: TransactionalSqlExecutor;
declare const tenantId: string;

await migrate({ executor, migrations });
await migrate({ executor, migrations: messaging, schema: defaultMessagingSchema });

const engine = campaignMessaging(executor, {
  capacity: { providerId: "push-account", maxConcurrent: 4, maxMessages: 120, windowMs: 60000 },
  frequencyLimit: { maxMessages: 2, windowMs: 86400000 },
  async check(tx, delivery, subjectId, signal) {
    signal.throwIfAborted();
    const { rows } = await tx.query<{ enabled: boolean; quiet_until: Date | null }>(
      "SELECT enabled, quiet_until FROM subscriptions WHERE tenant_id=$1 AND recipient_id=$2 AND subject_id=$3 FOR SHARE",
      [delivery.tenantId, delivery.recipientId, subjectId],
    );
    const contact = rows[0];
    if (!contact?.enabled) return { action: "skip", reason: "OPT_OUT" };
    if (contact.quiet_until && contact.quiet_until > new Date())
      return { action: "defer", until: contact.quiet_until };
    return { action: "send" };
  },
});
```

Derive `tenantId` from authenticated context. Scope the source audience in
the database before calling `review`. The default `maxRecipients` of 50,000
covers **all** supplied IDs including exclusions. Bound the source query to
the cap plus one and reject overflow. Use opaque recipient IDs and a stable
reason code for an exclusion. Avoid putting personal addresses or credentials
in payloads. The JSON payload limit is 65,536 bytes.

```ts
const tenant = engine.forTenant(tenantId);
const review = await tenant.review({
  subjectId: "late-opening",
  content: { channel: "push", topic: "hours", payload: { text: "Doors open at noon." } },
  recipients: [{ recipientId: "phone" }, { recipientId: "test-device", exclusion: "STAFF" }],
  sendAt: new Date(Date.now() + 60000),
  expiresAt: new Date(Date.now() + 3600000),
});
const ref = { subjectId: review.subjectId, revision: review.revision };
const page = await tenant.recipients({ ...ref, limit: 50 });
```

If a response is lost, recover the latest record with
`await tenant.current({ subjectId })`. Display the recovered revision again
before asking for confirmation. Never select a new revision silently.

Display the frozen content, schedule, included `total` and `excluded` count.
Pass `page.next` as `after` while a cursor exists. A change creates a new
review with `replaces: ref.revision`. Confirming a superseded revision raises
`CONFLICT`. Use a fresh subject ID for the next campaign after confirmation.

In a separate authorized operation, lock and recheck the actor, owner,
current draft and quota in a READ COMMITTED transaction. Join it using
`await tenant.inTransaction(tx).confirm(ref)`. Confirmation requires a
nonempty included audience. The schedule becomes visible on commit. A host
can enqueue a wake-up in this transaction or use an existing periodic sweep.
An optional `reserve(tx, {tenantId, subjectId, revision, total})` hook can
reject the confirmation by throwing. The `settle(tx, {tenantId, subjectId,
revision, used, released})` hook runs once at closure. Use both for database
writes only. Thrown errors roll back the transaction. Keep reservations
valid through the schedule and recovery period.

Call `pause(ref)`, `resume(ref)` or `cancel(ref)` on the same tenant client.
A pause prevents new admissions. A cancellation withdraws pending work
including retries. An already committed admission may still reach the
provider. Deadlines are exclusive. Keep polling to expire paused campaigns
and close abandoned submissions. Use `get(ref)` for current durable state.

For a separate management process `postgresCampaigns(executor, options)`
from `@makerkit/campaigns/postgres` exposes the review and scheduling client.
When using Messaging, prefer `engine.forTenant` throughout so cancellation
also revokes pending messages. Configure identical accounting hooks in every
process that can close a campaign.

## Dispatch and investigate

Pass a [Messaging sender](../messaging/README.md) to `engine.deliverNext(send)`
or `engine.run({ send, limit: 50, concurrency: 4 })`. Run the worker on a root
executor. The total step budget is shared across lanes. Step results describe
one poll. Empty queues, deferrals and exhausted budgets can leave work due
later. Use a recurring poll even when a worker exits on an error.

The worker gives due Messaging attempts priority. When the queue is empty it
takes one ready tenant and campaign in turn and publishes one recipient
transactionally. Each message points at the immutable content revision.
`delivery.subject` names the revision and `check` receives the host subject
ID separately. The sender receives the original payload.

The eligibility callback runs under the campaign lock on every attempt.
Coordinate opt-outs using the same row or address lock. Missing contacts,
revoked permissions and deleted owners should skip. Quiet hours should defer.
Respect the ten-second abort signal and set database lock and statement
timeouts too. A provider call begins only after the transaction has committed.

- `capacity` applies across tenants sharing a provider in this schema. Admission
  checks a rolling window and active leases. A confirmed temporary refusal
  backs off that provider for one second, doubling up to 128 seconds. Success
  reduces the next penalty. `frequencyLimit` is per tenant and recipient in
  this Messaging schema. Deferral consumes no provider attempt.
- Messaging owns the idempotency key, leases, retry policy and reference
  uniqueness. Forward `delivery.idempotencyKey` if supported and respect the
  sender's abort signal. Disable implicit transport retries. Return
  `{ reference: { mailbox, providerId } }` only on verified acceptance.
  Throw `MessageNotSentError` only for a confirmed retryable non-submission.
  Use `MessageRejectedError` with a safe code for a permanent refusal.
- A lost response, malformed reference or expired sending lease becomes
  `unknown`. A failed settlement leaves the lease in place. Recovery never
  resends an ambiguous message. If a closure hook repeatedly fails, inspect
  `maintenanceRetryAt` and the host transaction. Other campaigns can continue
  while that revision backs off for 30 seconds.

`get(ref)` separates `pending`, `sending` and `processed`. Processed recipients
include refusals, opt-outs, cancellations and uncertain outcomes. `accepted`
counts provider acceptance. `delivered` and `deliveryFailed` reflect later
receipts and are subsets of accepted. `failed` counts definitive submission
failures. Completion can include `unknown`. Unknown outcomes consume usage.

Use `recipients({ ...ref, issuesOnly: true })` for failures and uncertainty.
Inspect `history({ id: messageId })` for attempts. Verify the webhook signature
and tenant mapping before `receipt({ reference, status: "delivered" })`.
Retry unmatched callbacks after the acceptance transaction commits. Resolve
an unknown only from independent provider evidence with
`reconcile({ id: messageId, status: "sent", reference })` or
`reconcile({ id: messageId, status: "failed" })`. Reconciliation updates the
projection without dispatching or replaying a closed usage settlement. Apply
any billing adjustment explicitly in the same host transaction.

Retain the campaign, recipients, Messaging history and provider references
through settlement and reconciliation. Purge the tenant's delivery rows,
admissions and recovery entries with the host's erasure workflow.

## Check local throughput

The [qualification script](examples/qualify.ts) requires an explicit opt-in
and a disposable PostgreSQL database on loopback. It creates two random
schemas and drops them on exit. The sender runs in process, takes five
milliseconds and loses every 97th acknowledgement. No provider is contacted.

```sh
STACK_CAMPAIGN_QUALIFY=1 STACK_CAMPAIGN_SAMPLE=1200 \
  node libraries/campaigns/examples/qualify.ts
```

Set `STACK_TEST_DATABASE_URL` to the local test instance with an explicit
port and database name before running. Four tenants each review 25,000 IDs.
Omit `STACK_CAMPAIGN_SAMPLE` for the full 100,000 submissions. The script
checks unique keys, concurrency, per-tenant progress and unknown outcomes.
Throughput depends on the database, driver latency and sender.

## Freeze the audience

<!-- snippet:reset -->

```ts
import { snapshotAudience } from "@makerkit/campaigns";

const audience = snapshotAudience({
  tenantId: "museum",
  campaignId: "late-opening",
  recipientIds: ["phone", "tablet", "watch", "kiosk"],
  maxRecipients: 100,
});
```

The function copies an ordered list of distinct IDs into an immutable object.
It rejects duplicate IDs and oversize lists. Keep personal addresses out of
the snapshot. Resolve current addresses and preferences at claim time.

Start the campaign in a transaction. Derive the tenant from the signed-in
user, lock the draft, recheck permissions and store the approved content
revision. Insert one row per recipient with a stable message ID. Enforce
uniqueness per tenant, campaign and recipient. Persist the actual total,
reserve usage and enqueue the first job together. A zero-person campaign
can finish immediately.

For large audiences, use an equivalent database snapshot. Select at most
your cap plus one row from the authorized list. Roll back the whole start if
the actual inserted total exceeds the cap. A live filter or a preview count
can change between review and insertion.

## Connect a worker

```ts
import { runCampaignBatch, type CampaignBatch } from "@makerkit/campaigns";

type Notice = { contentRevision: string };
type Transport = Pick<CampaignBatch<Notice>, "claim" | "send" | "settle">;

async function deliver(job: { tenantId: string; campaignId: string }, transport: Transport) {
  return runCampaignBatch({
    ...job,
    ...transport,
    limit: 50,
    retry: { maxAttempts: 3, initialDelayMs: 60000, maxDelayMs: 300000, multiplier: 2 },
  });
}
```

Bind the job to a trusted scope. Each callback has a distinct responsibility.

1. **Claim** one row inside a transaction. Lock the campaign, check the live
   tenant and expected step, and enforce any shared rate limit. Recheck
   membership and suppression under the same lock used by opt-outs. Commit
   `sending` and increment the attempt **before** returning `claimed` with
   tenant, campaign, recipient, message ID, attempt and transport payload.
   Return `skipped` for a committed exclusion, `unknown` for an abandoned
   submission you closed, `idle` for no available work or `gone` for a
   removed or outdated job.
2. **Send** once outside the transaction. Set a bounded timeout and disable
   implicit retries in the transport. Use a stable provider idempotency key
   if supported. Only one worker system should own submission for a message.
3. **Settle** in a new transaction. Match the tenant, campaign, recipient,
   message ID, attempt and current `sending` state. Persist the outcome
   and return `{ status: "settled" }`. Return `{ status: "stale" }` for a
   lost claim. Reject if the commit outcome is unclear. On restart, close an
   expired `sending` claim as `unknown`, even if the crash might have
   happened before submission.

| Sender result                               | Settlement                                                                                                |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `sent`                                      | Accepted by the provider. Delivery may still fail later.                                                  |
| `failed`                                    | Definitive refusal. No automatic retry.                                                                   |
| `not_sent`                                  | Confirmed temporary refusal. Persist `pending` with the supplied delay or `failed` when attempts run out. |
| `unknown`, thrown error or invalid response | Submission may have succeeded. Never automatically resend.                                                |

For an unsuccessful result, choose a fixed code such as `BUSY`. Use 1–64
uppercase letters, digits or underscores beginning with a letter. Keep raw
provider messages out of codes. Return exactly `{ status: "not_sent", code }`
to grant a retry. The worker treats additional fields on this result as an
ambiguous response. The default retry policy allows five attempts
with delays of 30 seconds, one minute, two minutes and four minutes. A
`not_sent` response stops the batch. Enforce the retry delay in storage as
well as the queue so another worker cannot immediately claim the row.

The limit counts **all** claim calls, including skips. It bounds work and the
two sets used to catch repeated message or recipient IDs within one invocation.
Your database enforces uniqueness across workers and invocations. A batch
reports the number of provider submissions and why it stopped. `done` and
`idle` can both leave other rows outstanding. `retry` carries a delay,
`lease_lost` reports a stale settlement and `gone` ends an outdated job.
A claim or settlement exception rejects the batch. Use durable state to
recover. There is no exactly-once delivery guarantee.

## Settle usage

```ts
import { summarizeCampaign } from "@makerkit/campaigns";

const result = summarizeCampaign({
  total: 4,
  counts: { sent: 2, unknown: 1, skipped: 1 },
});
// { status: "complete", used: 3, released: 1 }
```

Read counts grouped by status in one consistent snapshot. Omit zero counts.
Any `pending` or `sending` row keeps the campaign active. On completion,
`sent` and `unknown` consume a unit each while `failed` and `skipped` release
one each. The host decides how to price those outcomes. In one transaction,
conditionally advance the current step and enqueue its successor, or finish
the campaign and settle the hold. Retain audience rows through settlement.

Catch `CampaignsError` with `isCampaignsError(error, code)`. Fix invalid inputs
(`INVALID_INPUT`), reduce oversize lists (`AUDIENCE_TOO_LARGE`) and investigate
missing or duplicated records (`INCONSISTENT_TOTAL`) before settling usage.
