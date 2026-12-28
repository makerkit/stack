# MakerKit Messaging

![MakerKit Messaging · @makerkit/messaging](../../docs/artwork/messaging/messaging-wide.svg)

Schedule reminders and order updates for recipients who have no app account.
Your server decides who may receive a message, checks consent and supplies a
sender for each channel. Messaging stores an idempotent request in PostgreSQL,
leases one due message at a time and tracks provider receipts. Use `publish` for
an event that happened once, `schedule` for a reminder that may move, and
`scheduleMany` for several related reminders that must change together.

Use [Notifications](../notifications/README.md) for app inbox entries and email
preferences. [Shared Inbox](../shared-inbox/README.md) owns the delivery of
conversation replies. Give each send a single owner.

## Install

```sh
pnpm add @makerkit/messaging @makerkit/stack-kit pg
```

Apply the independent migrations once at deployment. Use a root executor that
supports transactions for workers, scheduling, subject cancellation and provider reports. The default schema is `messaging`. To
choose a different schema, pass the same `schema` to `migrate` and
`postgresMessagingStore(executor, { schema })`.

<!-- snippet:preamble -->

```ts
import type { Pool } from "pg";

declare const pool: Pool;
```

```ts
import { createMessaging } from "@makerkit/messaging";
import { migrations, postgresMessagingStore } from "@makerkit/messaging/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

export const messaging = createMessaging({
  store: postgresMessagingStore(executor),
});
```

[Stack Kit](../stack-kit/README.md#executors) supplies the SQL executors,
migration runner, clock, cursor and retry helpers. It is the only runtime dependency.

### Upgrading a preview installation

Stop scheduling, cancellation and delivery workers before applying all
migrations. Wait for active writes and sends to finish. Deploy the new writers
together and restart workers with the same eligibility and frequency settings. Apply migrations through version 4 before publishing coded rejections. Version 4 indexes recovery queries and permits provider codes on terminal failures. Migration 2 adds event
history and a baseline `migrated` event for older rows. Migration 3 adds
channel history and rolling frequency limits. It uses the latest recorded
submission start for existing sends, or the legacy change time when no start
is available. Versions 2 and 3 backfill rows under exclusive locks. Allow time
for this on large installations. A restricted worker role needs SELECT and
INSERT on `message_event` alongside its message permissions.

Legacy `publish` calls may continue on separate single-channel keys. Avoid
overlapping old and new schedulers. They use different locks and replay rules
and can create duplicate reminders. Keep old workers stopped on rollback
because they cannot enforce routing, deadlines or frequency limits. If implementing a custom `MessagingStore`, update the
claim, decision, settlement and history contracts together. In particular,
`"frequency"` claims must leave abandoned host eligibility checks alone.
Admission must serialize per tenant and recipient before committing a send.

## Publish a one-off message

Read the tenant and recipient from trusted server context after authorizing the
request. Messaging performs no account lookup, preference check or inbox write.
Keep addresses and credentials out of the payload. The sender can resolve the
current destination from the tenant and recipient IDs at dispatch.

<!-- snippet:preamble -->

```ts
import type { MessagingService } from "@makerkit/messaging";

declare const messaging: MessagingService;
declare const tenantId: string, recipientId: string, sendAt: Date;
```

```ts
const messages = messaging.forTenant(tenantId);
const publication = await messages.publish({
  recipientId,
  key: "appointment/42/confirmed/v3",
  subject: "appointment/42",
  topic: "appointment_confirmed",
  channel: "whatsapp",
  payload: { appointmentId: "42", version: 3 },
  sendAt,
});
```

- `publish` returns `{ status: "published" | "duplicate", id }`. The key is
  unique per tenant and recipient. A replay returns the same ID even after
  cancellation or delivery. Change the key when the appointment changes.
- A different subject, topic, channel, payload or requested schedule under
  that identity throws `CONFLICT`. JSON object key order and equivalent
  timestamp offsets do not matter. Array order does.
- Omit `sendAt` for immediate delivery. Omission replays as immediate, even
  after time advances. Unknown publication fields and an explicit `sendAt: undefined`
  are refused to prevent accidental immediate delivery. Put custom fields inside
  `payload`. An explicit schedule accepts a `Date` or ISO date-time
  with an offset and up to millisecond precision. Past times are due immediately.
- `expiresAt` is an exclusive deadline for invoking the sender. It must follow an
  explicit `sendAt`. With no `sendAt`, a past deadline expires on the next poll.
  A retry or deferral due at or after the deadline expires immediately. An
  already started submission can still settle normally.
- The subject groups one resource's messages. Topic and channel are host-defined
  IDs. All IDs and keys must be 1–255 UTF-16 code units without control characters.
  The payload must be a JSON object of at most 65,536 UTF-8 bytes, nesting at most
  64 levels, without NUL or malformed Unicode.

## Replace a reminder

Use a stable `scheduleKey` and the positive, safe integer version of the
business record. A key is scoped to tenant, recipient and subject. Scheduled
keys and one-off publication keys are independent.

```ts
const messages = messaging.forTenant(tenantId);
const startsAt = new Date(sendAt.getTime() + 3_600_000);
const reminder = await messages.schedule({
  recipientId,
  subject: "appointment/42",
  scheduleKey: "one_hour_before",
  version: 3,
  topic: "appointment_reminder",
  channel: "whatsapp",
  payload: { appointmentId: "42" },
  sendAt,
  expiresAt: startsAt,
});
```

| Request                                       | Result                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------ |
| First version for a key                       | `scheduled` with a new ID                                                      |
| Higher version                                | `replaced` with a new ID. Pending or checking work on the old ID is cancelled. |
| Identical current version                     | `duplicate` with the same ID, even after cancellation or delivery              |
| Same version with different content or timing | Throws `CONFLICT`                                                              |
| Older version                                 | `stale` with the newer ID, no write                                            |

Every replacement creates a separate send with a new provider idempotency key.
An older send already in progress can still succeed. Its receipts and history
stay on its own ID, and it cannot retry after replacement. If the recipient
changes, cancel the old recipient's outstanding work explicitly.

### Schedule a sequence

```ts
const messages = messaging.forTenant(tenantId);
const invoice = { topic: "payment_reminder", channel: "sms", payload: { invoiceId: "9" } };
const sequence = await messages.scheduleMany({
  recipientId,
  subject: "invoice/9",
  version: 4,
  messages: [
    { ...invoice, scheduleKey: "due", sendAt },
    { ...invoice, scheduleKey: "overdue", sendAt: new Date(sendAt.getTime() + 86_400_000) },
  ],
});
```

Pass 1–100 distinct keys. A stale item returns `{ status: "stale", id }` for a
newer message. A conflict throws. Both leave the whole batch unchanged. Success
returns `{ status: "applied" | "duplicate", messages }` with results in input
order. Omitted keys stay unchanged. Each step becomes due independently.
Use `cancel` on payment and recheck the invoice in `canSend` before dispatch.

Use `messages.inTransaction(tx)` inside a READ COMMITTED transaction to commit
a schedule, publication or cancellation with the business change. Throw on a
stale result if the business change also needs to roll back.
See [Move an appointment and replace its reminder](docs/recipes/appointment-reminders.md).

Inside Stack Kit's `withSerializedSavepoint(tx, async (inner) => …)`, join with
`messages.inTransaction(inner)`. Work queued on the parent executor waits for
the savepoint to finish. Awaiting it inside the callback would deadlock.

## Deliver due messages

Run a bounded loop on a schedule. Each step can pick work from **any tenant**.
Check the recipient's current consent and resource version before sending.
Pass the stable idempotency key to the provider and disable unsafe transport retries.

<!-- snippet:preamble -->

```ts
import type { MessageDelivery } from "@makerkit/messaging";

declare function stillEligible(delivery: MessageDelivery, signal: AbortSignal): Promise<boolean>;
declare function quietUntil(delivery: MessageDelivery): Date | null;
declare function transportReady(channel: string): boolean;
declare function submitOnce(
  delivery: MessageDelivery,
  signal: AbortSignal,
): Promise<{ mailbox: string; providerId: string }>;
```

```ts
import { createMessaging, MessageNotSentError } from "@makerkit/messaging";
import { postgresMessagingStore } from "@makerkit/messaging/postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const worker = createMessaging({
  store: postgresMessagingStore(fromPg(pool)),
  frequencyLimit: { maxMessages: 3, windowMs: 3_600_000 },
  async canSend(delivery, signal) {
    if (!(await stillEligible(delivery, signal))) return { action: "skip", reason: "ineligible" };
    const until = quietUntil(delivery);
    return until ? { action: "defer", until } : { action: "send" };
  },
});

for (let count = 0; count < 50; count++) {
  const step = await worker.deliverNext(async (delivery, signal) => {
    if (!transportReady(delivery.channel)) throw new MessageNotSentError();
    return { reference: await submitOnce(delivery, signal) };
  });
  if (step.status === "idle") break;
}
```

The optional `canSend` callback runs before every attempt, including retries.
Use it for read-only checks. A check may repeat after a crash. A skip is final
and records a short, non-sensitive reason code. Defer to a future instant to
check again later. Neither spends an attempt. Cancelling or replacing a message
during the check invalidates its lease. A thrown check or 30-second timeout
raises `ELIGIBILITY_FAILED`. An invalid decision raises `INVALID_INPUT`. The row
stays `checking` until a worker with the hook can reclaim its two-minute lease.
Configure every worker consistently because workers without the hook can claim
pending messages directly.

The sender gets `tenantId`, `recipientId`, `id`, `subject`, `topic`, `channel`,
`payload`, `scheduleKey`, `version`, `expiresAt`, `attempt`, `channelAttempt` and
`idempotencyKey`. Attempts start at 1. Return the reference only on provider acceptance. Choose a stable `mailbox` covering the provider's
ID namespace, including account or chat where needed.

When the provider explicitly refuses a request, throw `new MessageRejectedError("131047")` from your sender. The worker records `failed` and `lastErrorCode: "PROVIDER_131047"`, releases the frequency slot and stops without retry or fallback. Supply a stable machine code of 1–55 ASCII letters, digits, underscores, periods or hyphens, starting with a letter or digit. Invalid details become `PROVIDER_REJECTED`. Stack Kit's `PermanentFailure` still works for an uncoded refusal. Never infer rejection from a transport failure.

**Throw `MessageNotSentError` only if the request definitely never reached the
provider.** A timeout, disconnect or missing acknowledgement is ambiguous.
Messaging never automatically attempts another send after possible acceptance.
A crash immediately after the sending lease commits can therefore lose an unsent message. Reconcile
an unknown outcome with the provider before considering a new publication.

| Worker result               | Stored status | Meaning                                                           |
| --------------------------- | ------------- | ----------------------------------------------------------------- |
| `idle`                      | —             | No due work was available. Keep the schedule running.             |
| `done`                      | `sent`        | The provider accepted the message and the reference was saved.    |
| `fallback`                  | `pending`     | The selected channel was unavailable. The next channel is queued. |
| `retry`                     | `pending`     | A confirmed non-submission was scheduled again.                   |
| `failed`, outcome `failed`  | `failed`      | A permanent rejection or the final permitted non-submission.      |
| `failed`, outcome `unknown` | `unknown`     | Submission is uncertain. No resend.                               |
| `skipped`                   | `skipped`     | The eligibility check declined the message.                       |
| `deferred`                  | `pending`     | Eligibility or the frequency limit postponed submission.          |
| `expired`                   | `expired`     | The submission window closed or the next attempt would miss it.   |
| `cancelled`                 | `cancelled`   | A replacement suppressed a retry of the older send.               |
| `lease_lost`                | —             | The original worker could no longer settle its claim.             |

Each non-idle step includes `tenantId` and `messageId`, even for an expired lease. The sender has 30 seconds. A response
after that deadline counts as a timeout even if the event loop delayed the abort
signal. A worker commits its claim before calling the sender. If the claim takes
the full two-minute lease to return, the worker reports `lease_lost` without
starting a send. With database time this guard includes connection pool waits.
If the worker crashes during sending or settlement fails, a later poll closes the sending lease
as `unknown` at expiry. A malformed reference or one already bound to another
message in the same tenant and mailbox also gives `unknown`.

`createMessaging({ store, retry })` accepts Stack Kit's `RetryPolicy`. Defaults
allow five attempts per channel, waiting 30 seconds, one minute, two minutes and four
minutes. Only confirmed non-submissions use this backoff. An optional `clock`
controls stored times for tests. Otherwise PostgreSQL supplies the time.

### Limit messages to one recipient

`frequencyLimit` is optional. The example above allows three messages per rolling
hour for each tenant and recipient across all channels and topics. Set
`maxMessages` to a positive integer and `windowMs` to 1 millisecond through
366 days. Eligibility runs first. The database reserves capacity when it
authorizes submission and releases its lock before the provider call.

In-flight, accepted and unknown submissions count from their start time.
Confirmed non-submission frees capacity. A later failed delivery receipt
still counts because the provider accepted the message. At capacity, a worker
defers to the first available slot or expires a message that would miss its
deadline. Look for `FREQUENCY_LIMIT` in history. A deferred message waits
until that time even if capacity is released earlier. Keep accepted and
unresolved rows for at least the full window.

### Choose a fallback channel

Supply either `channel` or an ordered `channels` list of 1–10 distinct channel
IDs to `publish`, `schedule` or each item in `scheduleMany`.

```ts
await messaging.forTenant(tenantId).publish({
  recipientId,
  key: "invoice/9/due",
  subject: "invoice/9",
  topic: "invoice_due",
  channels: ["sms", "email"],
  payload: { invoiceId: "9" },
});
```

Throw `ChannelUnavailableError` **only when this channel definitely cannot
accept the message**. A missing phone number is one example. The next channel
is queued in a separate worker step, with a fresh eligibility check and
idempotency key. `channelAttempt` restarts at one while `attempt` continues
across channels. History records each channel change. `get` returns the
original `channels` and current `channel`.

Use `MessageNotSentError` for a safe retry on the same channel. A timeout,
a crash during sending, an ambiguous response, a failed receipt or exhausted
retries never starts fallback. Explicitly skip the entire message in
`canSend` if consent has been withdrawn. The last unavailable channel ends
as `failed`. A missing sender configuration also fails the message.

### Use Twilio and Resend

Compose any host sender with the optional adapters. Resolve credentials,
content and destinations from trusted host data for the delivery's tenant.
The following example assumes this worker handles SMS and email. Configure
every channel used by the queue.

<!-- snippet:preamble -->

```ts
import type { TwilioMessage, ResendEmail } from "@makerkit/messaging/providers";

declare function prepareSms(
  delivery: MessageDelivery,
  signal: AbortSignal,
): Promise<TwilioMessage | null>;
declare function prepareEmail(delivery: MessageDelivery, signal: AbortSignal): Promise<ResendEmail>;
```

```ts
import { channelSender, ChannelUnavailableError } from "@makerkit/messaging";
import { twilioSender, resendSender } from "@makerkit/messaging/providers";

const send = channelSender({
  sms: twilioSender(async (delivery, signal) => {
    const sms = await prepareSms(delivery, signal);
    if (!sms) throw new ChannelUnavailableError();
    return sms;
  }),
  email: resendSender(prepareEmail),
});

await messaging.deliverNext(send);
```

For Twilio, return `{ accountSid, authToken, from, to, body }`. Use
`whatsapp:` addresses and `contentSid` with optional `contentVariables` in
place of `body` for WhatsApp templates. The mailbox is `twilio/<accountSid>`.
For Resend, return `{ apiKey, mailbox, from, to, subject, text, html? }` for
one recipient. Resend receives the channel's stable `Idempotency-Key`.

Both adapters make one POST using `fetch` and the worker's abort signal.
They refuse redirects. Any transport error, non-success response or missing
provider ID raises `PROVIDER_UNKNOWN` in the adapter and is stored as an unknown submission. Never include credentials in a publication.
See the [Twilio Messages API](https://www.twilio.com/docs/messaging/api/message-resource)
and [Resend email API](https://resend.com/docs/api-reference/emails/send-email).

## Find and cancel messages

```ts
const messages = messaging.forTenant(tenantId);
const subject = "appointment/42";
const page = await messages.list({ subject, recipientId, limit: 10 });
const sent = await messages.getByReference({
  mailbox: "whatsapp/support",
  providerId: "provider-123",
});

const result = await messages.cancel({ subject, topics: ["appointment_reminder"] });
```

For a tenant-wide recovery queue use `messages.list({ status: "unknown" })` or `messages.list({ status: "failed" })`. Failed results include failed receipts after acceptance. Inspect `receipt.status` separately. An expired sending lease appears as `unknown` on reads without another poll. The next poll or a verified reconciliation persists the expiry. An expired eligibility check is safe to repeat and stays out of this queue.

Without a recovery status, `list` requires a subject. Bulk `cancel` always requires a subject. Narrow by recipient or 1–100 topics.
Omitting topics selects all. Unknown filters and explicit `undefined` selectors
are invalid. A single `cancel({ id })` targets only that
publication. Cancellation returns `{ cancelled: number }` and affects pending and checking work,
including delayed retries. It cannot recall an in-flight send or prevent a later
publication. Scheduling and subject cancellation serialize per tenant and
subject. When changing several subjects in one transaction, acquire them in a
consistent order to avoid deadlocks.

`list` returns `{ items, nextCursor }` in descending original send time and ID
order. Pass the cursor back with the same filters until it is null. Page size
defaults to 25 and accepts 1–100. Summaries include the key, recipient, topic,
subject, channel, initial UTC send time, status, attempts, sanitized last error code
and optional reference. Payload and provider error text stay out of these reads.

## Record receipts and resolve an uncertain submission

Authenticate the webhook and derive the tenant and mailbox from the provider
account. Report its status using the same reference the sender returned.

```ts
const messages = messaging.forTenant(tenantId);
const reference = { mailbox: "whatsapp/support", providerId: "provider-123" };
const result = await messages.receipt({ reference, status: "delivered" });
const message = await messages.getByReference(reference);
if (message) {
  const timeline = await messages.history({ id: message.id, limit: 20 });
}
```

Submission and receipt have separate meanings. A provider can accept a send
(`status: "sent"`) and then fail delivery (`receipt.status: "failed"`).
Receipts advance in order of evidence, `sent` → `failed` → `delivered` → `read`.
They never trigger retries. A transition returns `recorded`, a repeat returns
`duplicate` and a weaker report returns `stale`. Retry an `unmatched` webhook
later if it arrived before the sender saved the reference.

Use `get({ id })` or `getByReference(reference)` for the current tenant's summary
or null. Check `nextAttemptAt`, `replacedById` and `skipReason` to explain where
work went. `history({ id, cursor, limit })` returns `{ items, nextCursor }` in
write order, oldest first, even when timestamps coincide. Cursors are specific
to the tenant and message. History excludes payloads and provider error text.

Only reconcile an `unknown` after independently verifying the outcome. Pass
`{ id, status: "sent", reference }` for acceptance or `{ id, status: "failed" }`
for confirmed failure to `messages.reconcile`. This returns the same four
outcomes as `receipt`. A conflicting provider binding throws `CONFLICT`.
Reconciliation never queues a send.

Keep rows for the full replay and provider callback windows. Removing a row
also removes its history and idempotency and provider bindings. Retain the
latest scheduled version to prevent an old request from recreating it.

## Errors

`isMessagingError(error, code?)` checks the stable error code. Invalid inputs
raise `INVALID_INPUT`. Reusing a key for changed content raises `CONFLICT`.
Passing a pool to `inTransaction` raises `TRANSACTION_REQUIRED`. Joined operations
at a different isolation level raise `UNSUPPORTED_ISOLATION`. Workers on joined
stores or query-only PostgreSQL executors raise `ROOT_STORE_REQUIRED`.

## Test a workflow

Install `@electric-sql/pglite` as a dev dependency for the in-process test helper.
It runs the real migrations. Use independent PostgreSQL sessions for concurrency tests.

<!-- snippet:reset -->

```ts
import assert from "node:assert/strict";
import { createTestMessaging } from "@makerkit/messaging/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";

const clock = fakeClock();
const { messaging, close } = await createTestMessaging({ clock });
try {
  const client = messaging.forTenant("clinic");
  const { id } = await client.publish({
    recipientId: "patient",
    key: "appointment/42/v1",
    topic: "reminder",
    subject: "appointment/42",
    channel: "sms",
    payload: { appointmentId: "42" },
    sendAt: new Date(clock.now().getTime() + 60_000),
  });
  const send = async () => ({ reference: { mailbox: "sms", providerId: "1" } });
  assert.equal((await messaging.deliverNext(send)).status, "idle");
  clock.advance(60_000);
  assert.deepEqual(await messaging.deliverNext(send), {
    status: "done",
    tenantId: "clinic",
    messageId: id,
  });
} finally {
  await close();
}
```
