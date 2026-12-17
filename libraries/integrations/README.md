# @makerkit/integrations

![MakerKit Integrations · @makerkit/integrations](../../docs/artwork/integrations/integrations-wide.svg)

Deliver tenant events to subscribed HTTPS endpoints as
[Standard Webhooks](https://www.standardwebhooks.com/), and receive them exactly once. Use it
when tenants register endpoints for your app's events. Publish an event in the transaction that
caused it, and a worker you schedule signs and sends one delivery per subscription and retries
failures. On the receiving side it verifies the signature and recognizes a repeated delivery.

PostgreSQL stores subscriptions, event payloads, delivery attempts and inbound receipts. The
host supplies the credential vault and the outbound transport. Requires PostgreSQL 13+ and a
runtime with Web Crypto. The only runtime dependency is
[`@makerkit/stack-kit`](../stack-kit/README.md).

## Install

Install `@makerkit/integrations`, `@makerkit/stack-kit` and your PostgreSQL driver (`pg` in
these examples; stack-kit lists [the other executors](../stack-kit/README.md#executors)), then
apply the migrations once at deploy time. The tables go into the `integrations` schema. To use
another, pass the same `schema` to `migrate` and to
`postgresIntegrationStore(executor, { schema })`.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { WebhookEnvelope, WebhookSecret } from "@makerkit/integrations";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";

declare const pool: Pool;
declare const tenantId: string, paymentEventId: string, invoiceId: string, deliveryId: string;
// Your secret store. `read` resolves to null when the key no longer exists.
declare const vault: {
  read(tenantId: string, keyId: string): Promise<WebhookSecret | null>;
  write(tenantId: string, keyId: string, secret: WebhookSecret): Promise<void>;
};
declare function applyVerifiedEvent(tx: SqlExecutor, envelope: WebhookEnvelope): Promise<void>;
```

```ts
import { createIntegrations } from "@makerkit/integrations";
import { migrations, postgresIntegrationStore } from "@makerkit/integrations/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

export const integrations = createIntegrations({
  store: postgresIntegrationStore(executor),
  // Optional: how the delivery worker retries a failed attempt. These are the defaults.
  retry: { maxAttempts: 5, initialDelayMs: 30_000, maxDelayMs: 3_600_000, multiplier: 2 },
});
```

`createIntegrations` also accepts `clock` (stored times default to the database clock, signing
timestamps to the host clock). [Deliver](#deliver) explains how the worker uses `retry`.

## Subscribe and publish

Every operation goes through `forTenant(tenantId)`, with the tenant taken from authenticated
server context. Authorize operator actions in the host.

<!-- snippet:preamble -->

```ts
import type { IntegrationService } from "@makerkit/integrations";

declare const integrations: IntegrationService;
```

```ts
import { generateWebhookSecret } from "@makerkit/integrations";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const hooks = integrations.forTenant(tenantId);

// Share the secret with the receiver and keep it in your vault under keyId.
const secret = generateWebhookSecret(); // "whsec_…"
await vault.write(tenantId, "ledger-2026-12", secret);
await hooks.createSubscription({
  id: "accounting",
  endpoint: "https://ledger.example/events",
  eventTypes: ["invoice.paid"],
  keyId: "ledger-2026-12",
});

// Publish in the same transaction as the invoice write.
await fromPg(pool).transaction(async (tx) => {
  await tx.query("UPDATE invoice SET paid = true WHERE id = $1", [invoiceId]);
  await hooks.inTransaction(tx).enqueue({
    id: paymentEventId,
    type: "invoice.paid",
    data: { invoiceId, note: undefined }, // undefined properties are dropped
  });
});
```

- `createSubscription` returns the subscription as
  `{ id, endpoint, eventTypes, enabled, disabledAt }` and throws `SUBSCRIPTION_CONFLICT` when
  the ID exists. `endpoint` is an `https:` URL of at most 2,048 characters without credentials,
  query string or fragment. `eventTypes` holds 1 to 100 types. A subscription receives the
  events whose `type` equals one of them.
- `keyId` names the signing secret in your vault. The package stores this reference, never
  the secret.
- `enqueue` returns `{ deliveries }`, the number of subscriptions selected at first publication.
  A subscription created later does not receive earlier events. Republishing an ID with the
  same type and data has no further effect; different content throws `EVENT_CONFLICT`.
  Deleting a subscription leaves the original count intact.
- A rollback removes the event and its deliveries. Pass the transaction callback's executor
  to `inTransaction`. Run `deliverNext` on the original client after commit.
- `data` is JSON. Object properties that are `undefined` are dropped, as `JSON.stringify` drops
  them; `undefined` inside an array, non-finite numbers and text PostgreSQL cannot store are
  refused with `INVALID_INPUT` before touching the database. The `Json` type accepts optional
  properties of type aliases; TypeScript does not let an `interface` satisfy an index
  signature, so map one first (`{ [K in keyof T]: T[K] }`).
- Payloads are limited to 256 KiB and envelopes to 1 MiB. Each delivery stores the exact body
  that is signed and sent, so it stays identical across retries, replay and key rotation.

### Rotate the key, pause and delete

```ts
import { generateWebhookSecret } from "@makerkit/integrations";

const hooks = integrations.forTenant(tenantId);

// Rotate the signing key: store the new secret, share it with the receiver, then switch.
await vault.write(tenantId, "ledger-2027-01", generateWebhookSecret());
await hooks.updateSubscription("accounting", { keyId: "ledger-2027-01" });

// Change where the events go and which ones.
await hooks.updateSubscription("accounting", {
  endpoint: "https://ledger.example/v2/events",
  eventTypes: ["invoice.paid", "invoice.voided"],
});

await hooks.updateSubscription("accounting", { enabled: false }); // pause
await hooks.updateSubscription("accounting", { enabled: true }); // resume
await hooks.deleteSubscription("accounting"); // { status: "deleted" }
```

`updateSubscription(id, { endpoint?, eventTypes?, keyId?, enabled? })` returns the updated
subscription. New event types apply to later publications; a new endpoint or `keyId` applies to
later claims, including retries. Every request names its key in the `webhook-key-id` header, so
a receiver that holds both secrets during a rotation can pick the right one.

`enabled: false` pauses claims and new publications; `enabled: true` resumes pending
deliveries. A disabled subscription is skipped by `enqueue`, so events published meanwhile are
never delivered to it.

`deleteSubscription(id)` deletes the subscription and its delivery history. Both calls throw
`NOT_FOUND` for an ID the tenant does not have.

## Deliver

`deliverNext(host, signal?)` claims, signs and sends one due delivery of the tenant. Discover
tenants with work through `integrations.dueTenants(limit)` on a schedule; a transactional
outbox message can wake the worker sooner, but keep the schedule for delayed retries and
expired leases. `dueTenants` returns tenant IDs, earliest due first. `limit` is 1 to 1,000 and
defaults to 100.

```ts
import type { WebhookHost } from "@makerkit/integrations";
import { PermanentFailure } from "@makerkit/stack-kit";

const host: WebhookHost = {
  resolveKey: async (tenant, keyId) => {
    const key = await vault.read(tenant, keyId); // a thrown error is retried
    if (key === null) throw new PermanentFailure("Signing key was deleted.");
    return key;
  },
  send: async ({ endpoint, headers, body, signal }) =>
    (await fetch(endpoint, { method: "POST", headers, body, signal, redirect: "manual" })).status,
};

// One scheduled run serves up to 50 tenants, 20 deliveries each.
for (const due of await integrations.dueTenants(50)) {
  const hooks = integrations.forTenant(due);
  for (let step = 0; step < 20; step++) {
    const result = await hooks.deliverNext(host);
    if (result.status === "idle") break; // nothing is due for this tenant
    switch (result.status) {
      case "done": // the endpoint answered 2xx
      case "retry": // failed, and due again after the retry delay
        break;
      case "failed": {
        // Not sent again until an operator replays it.
        const delivery = await hooks.getDelivery(result.deliveryId);
        console.warn("webhook failed", due, result.deliveryId, delivery?.lastFailure);
        break;
      }
      case "lease_lost": // outlived its lease, so the outcome was not recorded
        console.warn("webhook lease lost", due, result.deliveryId);
        break;
    }
  }
}
```

Each step returns one of these. Every status except `idle` carries `deliveryId`.

| `status`     | Meaning                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------- |
| `idle`       | The tenant has no due delivery.                                                                                |
| `done`       | The endpoint answered 2xx. The delivery is `delivered`.                                                        |
| `retry`      | The attempt failed. The delivery is `pending` again, due after the retry delay.                                |
| `failed`     | 410 Gone, a `PermanentFailure` or a failed last attempt. The delivery stays `failed` until someone replays it. |
| `lease_lost` | The lease ran out before the request was sent or before its outcome was recorded.                              |

- Each request carries `webhook-id` (the delivery ID, stable across retries),
  `webhook-timestamp` (Unix seconds) and `webhook-signature` (`v1,` plus the base64
  HMAC-SHA256 of `id.timestamp.body`), plus `webhook-key-id` naming the key version. Any
  Standard Webhooks verifier accepts them. The body is the JSON envelope
  `{ version: 1, deliveryId, eventId, type, data }`, where `deliveryId` equals `webhook-id`.
- A 2xx acknowledges the delivery. 410 Gone fails it and, if the endpoint still matches
  the claimed URL, disables the subscription
  (`enabled: false`, `disabledAt` set) until an operator re-enables it. A host callback that
  throws `PermanentFailure` fails it without retrying. Everything else is retried on the
  `retry` policy, which defaults to `defaultRetryPolicy` from `@makerkit/stack-kit`: 5 attempts,
  waiting 30 s, 1 min, 2 min and 4 min. `maxAttempts` counts the first attempt. The wait after
  failed attempt `n` is `initialDelayMs * multiplier ** (n - 1)`, capped at `maxDelayMs`. The
  maximum attempt count is 2,147,483,647. An invalid policy throws `INVALID_INPUT` from
  `createIntegrations`.
- Key lookup and sending share a 15-second deadline and the caller's signal. The PostgreSQL
  store checks the 60-second lease before sending and again at settlement. A lost or
  expired lease returns `lease_lost` even before another
  worker takes over. An expired final attempt fails with `lease_expired` unless a replay
  is pending. Receivers may see duplicates when an acknowledgement is lost.
- For an injected clock, use a transaction-capable executor such as `fromPg(pool)` so
  settlement holds the delivery lock while reading the clock. Custom query-only roots
  cannot hold that lock across statements. The default database clock works in one statement.
- Pass an `AbortSignal` as the second argument to stop on shutdown. A signal that is already
  aborted makes `deliverNext` reject before it claims anything. An attempt aborted in flight is
  recorded as `canceled` and retried.
- Enforce an approved destination at connection time, including resolved addresses and
  redirects. The package ships no network sender.

`dueTenants` reads a per-tenant next-work time that triggers keep current in the same
transaction as delivery and subscription changes. Keep multi-tenant writes ordered by tenant and
retry deadlocks or serialization failures from joined transactions. For example, a host
transaction that publishes twice to one tenant while another transaction deletes one of its
subscriptions can fail with `40P01` (deadlock detected): the delete locks the subscription and
then waits for the tenant's schedule row, which the first publication holds. Retry the whole
transaction. If a restore or maintenance job bypasses triggers, run
`SELECT integrations.refresh_ready($1)` (with your schema) for each affected tenant before
enabling workers.

## Operate

```ts
const hooks = integrations.forTenant(tenantId);

// Replay every failed delivery, one page at a time.
let cursor: string | null = null;
do {
  const page = await hooks.listDeliveries({ status: "failed", limit: 50, cursor });
  for (const failed of page.items) {
    await hooks.replay(failed.id); // { status: "queued" | "already_queued" }
  }
  cursor = page.nextCursor;
} while (cursor !== null);

const delivery = await hooks.getDelivery(deliveryId); // null when the tenant has no such delivery
const subscriptions = await hooks.listSubscriptions(); // ordered by ID, without keyId
```

Deliveries come newest first with UTC creation and next-attempt times, current and lifetime
attempt counts, and the last HTTP status and failure category; provider error text is never
stored. `status` is `pending`, `sending`, `delivered` or `failed`, and `listDeliveries` can
filter on it. `limit` is 1 to 100 and defaults to 25. Cursors are opaque; pass one back with the
same filters. Subscriptions never show their `keyId`.

| `lastFailure`   | The last attempt failed because                                         |
| --------------- | ----------------------------------------------------------------------- |
| `key_lookup`    | `resolveKey` threw, or the secret it returned could not sign.           |
| `transport`     | `send` threw, or returned something that is not an HTTP status.         |
| `http`          | The endpoint answered outside 2xx. `lastStatus` holds the status.       |
| `gone`          | The endpoint answered 410 Gone.                                         |
| `permanent`     | A host callback threw `PermanentFailure`.                               |
| `deadline`      | Key lookup and sending took longer than 15 seconds.                     |
| `canceled`      | The caller's signal aborted the attempt.                                |
| `lease_expired` | A worker stopped during the last allowed attempt and its lease ran out. |

`replay` requeues a delivered or failed row with its ID and body and resets its current attempt
budget. Because the ID and body are unchanged, a receiver that already recorded the delivery
sees the resend as a `duplicate`. For an unknown ID or another tenant's, `getDelivery` returns
`null` and `replay` throws `NOT_FOUND`.

Replaying a pending or sending delivery returns `already_queued`. A sending delivery remembers
the request until its attempt in flight settles:

- If that attempt succeeds, the delivery stays `delivered` and is not sent again. The replay
  asked for a resend, and the in-flight send is one.
- If it fails for any reason, including 410 Gone, `PermanentFailure` or a final attempt, the
  delivery returns to `pending` with a fresh attempt budget, due at once, as a replay of the
  failed row would. The worker step reports `retry`. A 410 still disables the subscription, so
  the delivery waits until the subscription is re-enabled.
- If the worker crashes during a final attempt, the expired lease requeues the delivery the same
  way instead of failing it with `lease_expired`.

Concurrent replays serialize on the delivery row: one returns `queued` and the others
`already_queued`. A replay also waits for a worker that is claiming or settling the row and
decides from its outcome. Replaying a pending delivery creates no row version, but it holds a
row lock until your transaction ends, and workers skip the row meanwhile.

## Receive exactly once

`verifyWebhook(secret, { id, timestamp, signature, body })` checks a Standard Webhooks request
from any sender against the raw body. It accepts any of several space-separated signatures and
throws `INVALID_SIGNATURE` on a mismatch or a timestamp more than 300 seconds off. Pass
`{ toleranceSeconds }` as the third argument to change that. `details.reason` is one of
`malformed_id`, `malformed_timestamp`, `timestamp_out_of_range`, `malformed_signature` or
`signature_mismatch`. `signWebhook(secret, { id, timestamp, body })` returns the
`webhook-signature` value for a message, which is useful for building a signed request in a
test.

For envelopes this package sent, `receiveWebhook` also validates the envelope and records a
receipt, so joined with your own write it applies each delivery once:

```ts
import { isIntegrationError } from "@makerkit/integrations";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

export async function receiveLedger(request: Request, secret: WebhookSecret): Promise<Response> {
  const body = new Uint8Array(await request.arrayBuffer());
  try {
    await fromPg(pool).transaction(async (tx) => {
      const receipt = await integrations
        .forTenant(tenantId)
        .inTransaction(tx)
        .receiveWebhook({
          source: "ledger",
          secret,
          id: request.headers.get("webhook-id") ?? "",
          timestamp: request.headers.get("webhook-timestamp") ?? "",
          signature: request.headers.get("webhook-signature") ?? "",
          body,
        });
      // "duplicate" is a repeat: acknowledge it without applying it again.
      if (receipt.status === "new") await applyVerifiedEvent(tx, receipt.envelope);
    });
  } catch (error) {
    if (isIntegrationError(error, "INVALID_SIGNATURE")) return new Response(null, { status: 401 });
    throw error; // nothing was applied
  }
  return new Response(null, { status: 204 });
}
```

`receiveWebhook` returns `{ status: "new" | "duplicate", envelope }`. A body that is not an
envelope this package sent, or is larger than 1 MiB, throws `INVALID_INPUT`.

Choose the tenant, source and secret from trusted host configuration and limit the body to
1 MiB while reading it. The receipt holds the SHA-256 of the body under the tenant, source and
`webhook-id`. An authenticated retry with identical bytes returns `duplicate`, even when its
timestamp changes; different bytes under the same ID throw `RECEIPT_CONFLICT`. Use READ
COMMITTED, or retry serialization failures from the start of the transaction, and commit
before acknowledging.

## Retention

Keep inbound receipts for at least the sender's full retry window, including manual redelivery;
their `received` time allows bounded age-based pruning. Keep outbound events and their
deliveries together while a publisher can republish the event ID or an operator can replay a
delivery. Then remove terminal deliveries and their unreferenced events in bounded
transactions, never pending or sending rows. Use event IDs that stay unique for the tenant
across archival periods.

The package has no purge call. In your schema, receipts are in `receipt`, deliveries in
`delivery` (state in `status`, age in `created`) and events in `event`.

## Errors

Every expected refusal is an `IntegrationError` with a stable `code`. Test for one with
`isIntegrationError(error, code)`, as the [receiver](#receive-exactly-once) does.

| Code                    | When                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`         | An argument failed validation. `details` holds `{ path, reason }`, never the rejected value. |
| `NOT_FOUND`             | `updateSubscription`, `deleteSubscription` or `replay` got an ID the tenant does not have.   |
| `SUBSCRIPTION_CONFLICT` | `createSubscription` got an ID that exists.                                                  |
| `EVENT_CONFLICT`        | `enqueue` reused an event ID for a different type or data.                                   |
| `RECEIPT_CONFLICT`      | `receiveWebhook` saw a `webhook-id` again with different bytes.                              |
| `INVALID_SIGNATURE`     | A signature or timestamp failed verification. `details.reason` says which.                   |
| `TRANSACTION_REQUIRED`  | `inTransaction` got a root executor instead of the transaction callback's executor.          |
| `ROOT_STORE_REQUIRED`   | `deliverNext` ran on a store that is bound to a transaction.                                 |

A malformed `schema` option throws the stack-kit `INVALID_SCHEMA` error.

## Testing your app

`@makerkit/integrations/testing` runs the real migrations on an in-process PGlite database. Add
`@electric-sql/pglite` as a dev dependency.

```ts
import assert from "node:assert/strict";
import { generateWebhookSecret } from "@makerkit/integrations";
import type { WebhookHost } from "@makerkit/integrations";
import { createTestIntegrations } from "@makerkit/integrations/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";

const clock = fakeClock();
const secret = generateWebhookSecret();
const { integrations: service, close } = await createTestIntegrations({ clock });
try {
  const hooks = service.forTenant("acme");
  await hooks.createSubscription({
    id: "crm",
    endpoint: "https://crm.example/hooks",
    eventTypes: ["contact.created"],
    keyId: "crm-1",
  });
  await hooks.enqueue({ id: "contact-1", type: "contact.created", data: { name: "Ada" } });

  const bodies: string[] = [];
  const respond = (status: number): WebhookHost => ({
    resolveKey: async () => secret,
    send: async ({ body }) => {
      bodies.push(body);
      return status;
    },
  });

  // A 503 is retried 30 seconds later with the same body.
  assert.equal((await hooks.deliverNext(respond(503))).status, "retry");
  clock.advance(30_000);
  assert.equal((await hooks.deliverNext(respond(204))).status, "done");
  assert.equal(bodies[0], bodies[1]);
} finally {
  await close();
}
```

`createTestIntegrations` also accepts `retry` and `schema`, and returns the database `executor`
for assertions and host-transaction tests. PGlite is a single session, so prove concurrency
against real PostgreSQL.

## Verify locally

From the Stack repository root, with a disposable PostgreSQL database:

```sh
pnpm exec vp run --filter @makerkit/integrations build
pnpm --filter @makerkit/integrations test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack \
  pnpm --filter @makerkit/integrations test:postgres
```

The unit suite checks interoperability in both directions with the official `standardwebhooks`
package. The PostgreSQL suite creates and drops its own uniquely named schemas.
