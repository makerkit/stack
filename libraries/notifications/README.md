# Makerkit Notifications

![MakerKit Notifications · @makerkit/notifications](../../docs/artwork/notifications/notifications-wide.svg)

`@makerkit/notifications` saves an inbox item and queues its email in one PostgreSQL write.
Publish inside the transaction that caused the notification, and both commit or roll back with
it. A worker you schedule then sends each queued email through your own sender and retries
failures. Recipients page their inbox, mark items read and choose per topic whether they get
inbox items, email, both or neither.

The app authorizes recipients and supplies the email sender. The only runtime dependency is
[`@makerkit/stack-kit`](../stack-kit/README.md); there is no dependency on an email provider.

## Install

Install `@makerkit/notifications`, `@makerkit/stack-kit` and your PostgreSQL driver (`pg` in
these examples; stack-kit lists [the other executors](../stack-kit/README.md#executors)), then
apply the migrations once at deploy time. The tables go into the `notifications` schema. To use
another, pass the same `schema` to `migrate` and to
`postgresNotificationsStore(executor, { schema })`.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { Pool } from "pg";

declare const pool: Pool;
declare const tenantId: string, recipientId: string, invitationId: string, notificationId: string;
declare function sendEmail(input: {
  to: string;
  subject: string;
  text: string;
  idempotencyKey: string;
  signal: AbortSignal;
}): Promise<{ status: number }>;
declare function emailAddressOf(tenantId: string, recipientId: string): Promise<string>;
```

```ts
import { createNotifications } from "@makerkit/notifications";
import { migrations, postgresNotificationsStore } from "@makerkit/notifications/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

export const notifications = createNotifications({
  store: postgresNotificationsStore(executor),
  // Optional: how the email worker retries a failed send. These are the defaults.
  retry: { maxAttempts: 5, initialDelayMs: 30_000, maxDelayMs: 3_600_000, multiplier: 2 },
});
```

`createNotifications` also accepts `clock`, a `{ now(): Date }` source for stored times that
defaults to the database clock. [Send email](#send-email) explains how the worker uses `retry`.

For another migration tool, `await renderSql({ migrations })` from `@makerkit/stack-kit/sql`
returns the script. See [Migrations](../stack-kit/README.md#migrations) in stack-kit.

## Publish

Publish from trusted server code. Take the tenant and recipient from the authenticated action,
never from a request body. To publish atomically with your own write, bind the client to the
host transaction with `inTransaction`. Pass the transaction callback's executor. Passing
the pool's root executor throws `TRANSACTION_REQUIRED`.

<!-- snippet:preamble -->

```ts
import type { NotificationsService } from "@makerkit/notifications";

declare const notifications: NotificationsService;
```

```ts
import { fromPg } from "@makerkit/stack-kit/sql/pg";

await fromPg(pool).transaction(async (tx) => {
  await tx.query("INSERT INTO invitation (id) VALUES ($1)", [invitationId]);
  const publication = await notifications
    .forTenant(tenantId)
    .inTransaction(tx)
    .publish({
      recipientId,
      key: `invite/${invitationId}`,
      topic: "invitations",
      title: "You were invited",
      body: "Open the workspace to review the invitation.",
      defaults: { inbox: true, email: true },
    });
  return publication.status; // "published", or "duplicate" for a replay
});
```

`publish` returns `{ status, id, inbox, email }`. `id` is the notification's ID, which
`markRead` and `deliveryStatus` take. `inbox` and `email` say which channels this publication
uses once the recipient's preferences are applied. Outside a transaction, call
`notifications.forTenant(tenantId).publish(input)` directly.

| Field                         | Rules                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `recipientId`, `key`, `topic` | IDs: 1 to 255 characters, no control characters.                                                          |
| `key`                         | Identifies the event. Unique per tenant and recipient, so one key can go to several recipients.           |
| `topic`                       | The name a recipient's preferences are stored under. Topics are not registered: any ID is a topic.        |
| `title`, `body`               | Text that is not blank, at most 300 and 4,000 characters.                                                 |
| `defaults`                    | The channels to use when the recipient has no preference for the topic. Both `inbox` and `email` are set. |

Republishing the same key with the same content returns the first publication with
`status: "duplicate"`, even if preferences changed meanwhile. Different content (topic, title,
body or defaults) under the same key throws `NotificationsError` with code `CONFLICT`. A
recipient's topic preferences apply to later publications and override `defaults`.

## Inbox

```ts
import { isNotificationsError } from "@makerkit/notifications";

const inbox = notifications.forTenant(tenantId).forRecipient(recipientId);

const page = await inbox.inbox({ limit: 20 }); // { items, nextCursor }
if (page.nextCursor !== null) {
  // The next, older page.
  await inbox.inbox({ limit: 20, cursor: page.nextCursor });
}
const unread = await inbox.unreadCount(); // unread inbox items, for a badge

try {
  // The ID comes from the client, so expect one this recipient does not have.
  await inbox.markRead(notificationId); // { status: "read" | "already_read" }
} catch (error) {
  if (!isNotificationsError(error, "NOT_FOUND")) throw error;
}

// The recipient turns off email for invitations and keeps the inbox items.
await inbox.setPreferences("invitations", { inbox: true, email: false });
const override = await inbox.preferences("invitations"); // null when the defaults apply
```

Items are newest first, each `{ id, topic, title, body, createdAt, readAt }`. `createdAt` and
`readAt` are ISO 8601 UTC strings, and `readAt` is `null` until the item is read. `limit` is 1 to
100 and defaults to 25. `nextCursor` is an opaque string, or `null` on the last page; pass it
back as `cursor`. A `null` cursor returns the first page.

Unknown or foreign IDs throw `NOT_FOUND`, so one recipient cannot probe another's
notifications. A notification published without the inbox channel is not listed or counted, and
`markRead` answers `NOT_FOUND` for it.

For an unread badge, expose an authenticated endpoint that returns only `unreadCount()`. Poll it
at least 60 seconds apart per visible tab and pause while the tab is hidden. A partial index
covers unread inbox rows.

## Send email

`notifications.deliverNext(send)` claims one due email, of any tenant, calls your sender and
records the outcome. Run it on a schedule and keep calling it until it returns
`{ status: "idle" }` or your batch limit is reached. Keep the schedule running: it picks up
delayed retries and expired leases.

Call it on the service from [Install](#install), outside the publication transaction, so it
sends only committed publications. A service built over a transaction-bound store throws
`ROOT_STORE_REQUIRED` before sending.

```ts
import type { EmailSender } from "@makerkit/notifications";
import { PermanentFailure } from "@makerkit/stack-kit";

const send: EmailSender = async ({ scope, notification, idempotencyKey }, signal) => {
  const response = await sendEmail({
    to: await emailAddressOf(scope.tenantId, scope.recipientId),
    subject: notification.title,
    text: notification.body,
    idempotencyKey,
    signal,
  });
  // A rejected address will not start working on a retry.
  if (response.status === 422) throw new PermanentFailure("Recipient rejected.");
  if (response.status >= 400) throw new Error(`Provider returned ${response.status}`);
};

// One scheduled run sends up to 50 emails.
for (let step = 0; step < 50; step++) {
  const result = await notifications.deliverNext(send);
  if (result.status === "idle") break; // nothing is due
  switch (result.status) {
    case "done": // sent
    case "retry": // failed, and due again after the retry delay
      break;
    case "failed": // will not be sent again
    case "lease_lost": // outlived its lease, so the outcome was not recorded
      console.warn(`notification ${result.notificationId}: email ${result.status}`);
      break;
  }
}
```

Each step returns one of these. Every status except `idle` carries `notificationId`.

| `status`     | Meaning                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| `idle`       | No email is due. Stop until the next scheduled run.                                                      |
| `done`       | The sender returned. The email is `sent`.                                                                |
| `retry`      | The sender threw or timed out. The email is `pending` again, due after the retry delay.                  |
| `failed`     | The sender threw `PermanentFailure`, or the last allowed attempt failed. The email is `failed` for good. |
| `lease_lost` | The step outlived its two-minute lease, so its late result was discarded. A later step claims the email. |

- The sender gets the scope, the content, a provider idempotency key that is stable across
  retries, and a 30-second abort signal. Resolve contact details at send time. A send that
  outlives the signal counts as a failed attempt, even when the sender ignores the signal.
- Throwing `PermanentFailure` fails the email at once. Any other error is retried on the
  `retry` policy, which defaults to `defaultRetryPolicy` from `@makerkit/stack-kit`: 5
  attempts, waiting 30 s, 1 min, 2 min and 4 min. `maxAttempts` counts the first attempt. The
  wait after failed attempt `n` is `initialDelayMs * multiplier ** (n - 1)`, capped at
  `maxDelayMs`. Custom policies accept up to 2,147,483,647 attempts and delays in
  milliseconds, including delays longer than 25 days. An invalid policy throws
  `INVALID_INPUT` from `createNotifications`.
- An expired lease is claimed again as a new attempt. When the expired attempt was the last
  one the `retry` policy allows, the email is failed with `LEASE_EXPIRED` instead of resent,
  and `attempts` stays at the attempts actually started. A `pending` email always gets the
  attempt it was scheduled for, even when `maxAttempts` was lowered below its count since;
  if that attempt fails, the email fails with the attempt's own error code.

### Delivery status

`deliveryStatus(id)` reports the email state of one notification. It throws `NOT_FOUND` for an
ID the recipient has no notification for.

```ts
const delivery = await notifications
  .forTenant(tenantId)
  .forRecipient(recipientId)
  .deliveryStatus(notificationId);
// For example { status: "failed", attempts: 5, lastErrorCode: "SEND_FAILED" }
```

| `status`     | Meaning                                                                 |
| ------------ | ----------------------------------------------------------------------- |
| `suppressed` | The publication did not use the email channel. Nothing is sent.         |
| `pending`    | Queued for its first attempt or for a retry.                            |
| `sending`    | A worker holds the lease.                                               |
| `sent`       | The sender returned.                                                    |
| `failed`     | No attempt remains, or the failure was permanent. It is not sent again. |

`attempts` counts the send attempts started. `lastErrorCode` is the code of the last failed
attempt, and `null` before any failure and after a successful send. It is a short code, never
message text: `PERMANENT_FAILURE`, `TIMEOUT`, `LEASE_EXPIRED`, the `code` of any Stack error the
sender threw, or `SEND_FAILED` for anything else.

`failed` means the provider outcome may be unknown; providers without idempotency may deliver
duplicates when an acknowledgement is lost.

## Retention

Choose an event-key replay window that covers delays and retries from your publishers. Keep each
row for that window, because the notification also serves as the publication receipt. Delete
expired rows in bounded batches only after the inbox retention period and the replay window have
both elapsed, and keep pending and sending rows until the worker reaches a terminal state.
Deleting a notification makes its key publishable again.

The package has no purge call. The rows are in the `notification` table of your schema, with the
age in `created_at` and the email state in `email_state`.

## Errors

Every expected refusal is a `NotificationsError` with a stable `code`. Test for one with
`isNotificationsError(error, code)`, as the [Inbox](#inbox) example does.

| Code                   | When                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`        | An argument failed validation. `details` holds `{ path, reason }`, never the rejected value. |
| `CONFLICT`             | `publish` reused a key for different content.                                                |
| `NOT_FOUND`            | `markRead` or `deliveryStatus` got an ID the recipient has no notification for.              |
| `TRANSACTION_REQUIRED` | `inTransaction` got a root executor instead of the transaction callback's executor.          |
| `ROOT_STORE_REQUIRED`  | `deliverNext` ran on a service whose store is bound to a transaction.                        |

A malformed `schema` option throws the stack-kit `INVALID_SCHEMA` error.

## Testing your app

`@makerkit/notifications/testing` runs the real migrations on an in-process PGlite database.
Add `@electric-sql/pglite` as a dev dependency.

```ts
import assert from "node:assert/strict";
import { createTestNotifications } from "@makerkit/notifications/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";

const clock = fakeClock("2026-01-01T00:00:00Z");
const { notifications: service, close } = await createTestNotifications({ clock });
try {
  const { id } = await service.forTenant("acme").publish({
    recipientId: "alice",
    key: "welcome",
    topic: "account",
    title: "Welcome",
    body: "Your account is ready.",
    defaults: { inbox: true, email: true },
  });

  // The first send fails. The retry is due 30 seconds later.
  const failed = await service.deliverNext(async () => {
    throw new Error("Provider is down.");
  });
  assert.deepEqual(failed, { status: "retry", notificationId: id });

  clock.advance(30_000);
  const subjects: string[] = [];
  const sent = await service.deliverNext(async ({ notification }) => {
    subjects.push(notification.title);
  });
  assert.deepEqual(sent, { status: "done", notificationId: id });
  assert.deepEqual(subjects, ["Welcome"]);
} finally {
  await close();
}
```

`createTestNotifications` also accepts `retry` and `schema`, and returns the database
`executor` for assertions and host-transaction tests. PGlite is a single session, so prove
concurrency against real PostgreSQL.

## Verify locally

From the Stack repository root, with a disposable PostgreSQL database:

```sh
pnpm exec vp run --filter @makerkit/notifications build
pnpm --filter @makerkit/notifications test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack \
  pnpm --filter @makerkit/notifications test:postgres
```

The PostgreSQL suite creates and drops its own uniquely named schemas.
