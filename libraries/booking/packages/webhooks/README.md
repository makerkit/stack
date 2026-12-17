# @makerkit/booking-webhooks

Deliver booking events to trusted HTTPS endpoints with HMAC signatures and
durable, independent progress for each tenant and consumer. Requires PostgreSQL
schema version 1 or later. The same worker serves bookings written through Drizzle.

## Install and run

Install the schema with `makerkit-booking migrate` before starting dispatchers.
See [Install and migrate](../postgres/README.md#install-and-migrate). Schema
version 1 creates the outbox tables the dispatcher reads.

Use a database connection with the permissions below. The executor must run each
query as its own committed PostgreSQL statement under READ COMMITTED. Do not pass
the connection of an already-open transaction.

```ts
import { createWebhookDispatcher } from "@makerkit/booking-webhooks";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.WEBHOOK_DATABASE_URL });
const webhooks = createWebhookDispatcher({
  executor: { query: (sql, params) => pool.query(sql, params) },
});

const consumer = { tenantId: "clinic", consumerId: "crm" };

// Once per tenant and destination. Repeating this call preserves its progress.
await webhooks.initialize({ ...consumer, start: "latest" });

// Call from a scheduled worker. Keep the destination and secret in server configuration.
const secret = process.env.CRM_WEBHOOK_SECRET;
if (!secret) throw new Error("CRM_WEBHOOK_SECRET is required");

const result = await webhooks.dispatch({
  ...consumer,
  endpoint: "https://crm.example.com/booking-events",
  secret,
  limit: 20,
});
console.info(result.status, result.delivered);
```

`createWebhookDispatcher` performs no I/O. Its options:

| Option         | Default   | Meaning                                                                       |
| -------------- | --------- | ----------------------------------------------------------------------------- |
| `executor`     | Required  | `{ query(sql, params) }` returning `{ rows }`                                 |
| `schema`       | `booking` | The booking schema name                                                       |
| `timeoutMs`    | 10,000    | HTTP timeout for one delivery, 1 to 60,000                                    |
| `retryDelayMs` | 30,000    | Wait after a failed delivery before the next attempt, 1 to 3,600,000 (1 hour) |

`initialize` takes `start: "latest"` to deliver only events written from now on,
or `start: "beginning"` to replay all retained events. Events have tenant-local
commit order. Positions are decimal strings, including values above JavaScript's
safe-integer limit. Retain event history while workers use these cursors.

`dispatch` sends up to `limit` events one at a time (20 by default, at most 100)
and returns `{ delivered, status }`. `delivered` counts durable acknowledgements
by that invocation.

| Status            | Meaning                                              | Next step                                                           |
| ----------------- | ---------------------------------------------------- | ------------------------------------------------------------------- |
| `drained`         | No undelivered events remain                         | Run again on the normal schedule                                    |
| `limit_reached`   | The batch delivered `limit` events                   | It is safe to schedule another batch at once                        |
| `busy`            | Another worker holds this consumer's lease           | Run again on the normal schedule                                    |
| `retry_scheduled` | A delivery failed, or the retry delay has not passed | Run again on the normal schedule; if it repeats, check the endpoint |
| `lease_lost`      | The lease expired before the result was recorded     | Run again on the normal schedule; the event may be delivered twice  |

A delivery succeeds when the endpoint answers with a 2xx status. A failed event
blocks the next event for that consumer. Other consumers and tenants progress
independently.

### Handle dispatcher errors

Invalid input and storage problems throw a `WebhookError` with a `code`.

| Code             | Cause                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------- |
| `invalid_input`  | An option, ID, endpoint or secret is outside its supported form                                         |
| `cursor_missing` | `dispatch` ran before `initialize` for this tenant and consumer                                         |
| `outbox_gap`     | The next event position is missing from history. Delivery for this consumer stops until it is diagnosed |
| `storage_failed` | A query failed or returned an unexpected row. The message omits the database error                      |

```ts
import { WebhookError } from "@makerkit/booking-webhooks";
import type { WebhookDestination, WebhookDispatcher } from "@makerkit/booking-webhooks";

/** Returns true when another batch can run at once. */
export async function runBatch(
  webhooks: WebhookDispatcher,
  destination: WebhookDestination,
): Promise<boolean> {
  try {
    const result = await webhooks.dispatch(destination);
    return result.status === "limit_reached";
  } catch (error) {
    if (error instanceof WebhookError && error.code === "storage_failed") {
      // The database refused or dropped a query. The next scheduled run continues from the cursor.
      return false;
    }
    throw error;
  }
}
```

### Endpoints and secrets

Endpoints must be HTTPS URLs without credentials or a fragment. Tenant and
consumer IDs are nonempty strings of at most 255 UTF-8 bytes.
Secrets must have at least 32 UTF-8 bytes. Use a cryptographically random value
for each destination. Endpoints are application configuration and should never
come directly from an untrusted request. Requests have redirects disabled and a
10-second timeout by default. Failed requests retry after 30 seconds by default.
Dispatch signs one complete event in memory at a time. Bound text your app puts
into booking event payloads, such as cancellation reasons, to fit your worker
memory and the receiver's request-size limit.

## Event format

Each request is a `POST` with a JSON body, the `WebhookEvent` type:

```json
{
  "version": 1,
  "tenantId": "clinic",
  "eventId": "evt_019b2f6e-7c1a-7d43-9a55-0c8f1e2d3b4a",
  "bookingId": "bk_019b2f6e-7c19-7b02-8e11-5a6b7c8d9e0f",
  "sequence": 1,
  "position": "42",
  "occurredAt": "2026-12-14T09:30:00.000Z",
  "type": "created",
  "payload": {
    "v": 1,
    "startsAt": "2026-12-21T10:00:00.000Z",
    "endsAt": "2026-12-21T10:30:00.000Z",
    "status": "confirmed"
  }
}
```

`sequence` is the booking's version after the write, and `position` is the
event's place in the tenant's outbox. The payload depends on `type`. Handle an
unknown type with a default branch, because new types can be added.

| `type`        | `payload` fields besides `v: 1`                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------- |
| `created`     | `startsAt`, `endsAt`, `status` (`held`, `pending` or `confirmed`)                                                 |
| `rescheduled` | `from` and `to`, each `{ startsAt, endsAt }`. A transfer adds `bookingTypeId` to both and `resourceIds` to `from` |
| `cancelled`   | `reason`, a string or `null`                                                                                      |
| `rejected`    | `reason`, a string or `null`                                                                                      |
| `confirmed`   | None                                                                                                              |
| `approved`    | None                                                                                                              |
| `expired`     | None                                                                                                              |

## Creation and confirmation

A `created` event records a reservation's initial state in `payload.status`.
Send an immediate confirmation for `confirmed`. For a `held` reservation, wait
for its `confirmed` event. For a `pending` approval request, wait for its
`approved` event.

Older SDK writers omitted the status for both holds and immediately confirmed
bookings. Treat a missing status as unknown and skip automatic confirmation from
that event. This applies to historical replays and to events from older writers
still running during a rollout. A later booking read gives its current state
and cannot establish which state the creation event originally represented.

## Verify a delivery

Preserve the raw request bytes. The signature is `v1=<lowercase hexadecimal>`
in `x-makerkit-booking-signature`. The `x-makerkit-booking-timestamp` header is
Unix time in seconds. HMAC-SHA-256 signs the ASCII timestamp, a literal period
and those exact bytes. The package verifier checks the signature and accepts a
default clock tolerance of five minutes. It returns `false` for a malformed
header, a stale timestamp or a wrong signature, and does not throw for them.
Pass `toleranceSeconds` to change the window.

The receiver below verifies, decodes and then applies the event. `applyOnce`
stands for your own code: it records `(tenantId, eventId)` and applies the
effect in one transaction, and does nothing when the pair is already recorded.

<!-- snippet:preamble -->

```ts
import type { WebhookEvent } from "@makerkit/booking-webhooks";

declare function applyOnce(event: WebhookEvent): Promise<void>;
```

```ts
import {
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@makerkit/booking-webhooks";

export async function receiveBookingEvent(request: Request, secret: string): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  const verified = await verifyWebhookSignature({
    body,
    timestamp: request.headers.get(WEBHOOK_TIMESTAMP_HEADER) ?? "",
    signature: request.headers.get(WEBHOOK_SIGNATURE_HEADER) ?? "",
    secret,
  });
  if (!verified) return new Response(null, { status: 401 });

  const event: WebhookEvent = JSON.parse(new TextDecoder().decode(body));
  await applyOnce(event);

  return new Response(null, { status: 204 });
}
```

Bound request size at your HTTP boundary. Verify before decoding the envelope.
Deduplicate `(tenantId, eventId)` in the same transaction as the receiver's
business effect and respond with 2xx after that transaction commits. Lease
recovery can produce duplicates, including late duplicates. During secret
rotation, accept the current and previous trusted keys for your transition
window, then remove the previous key.

## Permissions

Use a separate, trusted dispatcher role. This example assumes the default schema
and an existing role named `booking_dispatcher`. Substitute your deployment's
identifiers. The role can operate on all tenants in the booking schema, so bind
tenant and consumer IDs in infrastructure controlled by the application.

```sql
GRANT USAGE ON SCHEMA booking TO booking_dispatcher;
GRANT SELECT (tenant_id, last_position) ON booking.booking_event_heads TO booking_dispatcher;
GRANT SELECT (tenant_id, id, booking_id, sequence, outbox_position, occurred_at, type, payload)
  ON booking.booking_events TO booking_dispatcher;
GRANT SELECT ON booking.booking_webhook_cursors TO booking_dispatcher;
GRANT INSERT (tenant_id, consumer_id, position) ON booking.booking_webhook_cursors TO booking_dispatcher;
GRANT UPDATE (position, lease_token, lease_until, retry_at)
  ON booking.booking_webhook_cursors TO booking_dispatcher;
```
