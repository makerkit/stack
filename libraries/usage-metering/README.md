# Usage Metering

![MakerKit Usage Metering · @makerkit/usage-metering](../../docs/artwork/usage-metering/usage-metering-wide.svg)

`@makerkit/usage-metering` records usage events in an idempotent, append-only ledger and returns
exact event-time totals, overall or per UTC day. Use it for API calls, processed items or credits.
[Entitlements](../entitlements/README.md) supplies plan policy,
[Limits](../limits/packages/limits/README.md) makes admission decisions, and your billing system
invoices.

```sh
pnpm add @makerkit/usage-metering @makerkit/stack-kit pg
```

## Set up

Apply the migrations once with a trusted schema owner. The ledger lives in the `usage_metering`
schema unless you pass the same `schema` to `migrate` and to
`postgresUsageStore(executor, { schema })`.

<!-- snippet:preamble -->

```ts
import { createUsageMeter, toJsonSafe } from "@makerkit/usage-metering";
import { migrations, postgresUsageStore } from "@makerkit/usage-metering/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

declare const tenantId: string; // from the authenticated session

const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await migrate({ executor, migrations });
const meter = createUsageMeter({ store: postgresUsageStore(executor) });
```

## Record and read usage

```ts
const usage = meter.forTenant(tenantId);
const occurredAt = "2026-11-30T18:30:00Z";

const event = { meter: "processed-items", key: "job/42", quantity: 7n, occurredAt };
await usage.record(event); // { status: "recorded" }
await usage.record(event); // { status: "duplicate" }: a retry of the same key counts once

// A correction has its own key, references its original and takes the original's time.
await usage.record({
  meter: "processed-items",
  key: "correction/42",
  adjustmentOf: "job/42",
  quantity: -2n,
}); // { status: "recorded" }

const month = {
  meter: "processed-items",
  from: "2026-11-01T00:00:00Z",
  to: "2026-12-01T00:00:00Z",
};
const total = await usage.total(month); // { quantity: 5n, events: 2n }
// One entry per UTC day, 30 here. The last is
// { day: "2026-11-30T00:00:00.000Z", quantity: 5n, events: 2n }.
const chart = await usage.totals({ ...month, groupBy: "day" });
const body = JSON.stringify(chart.map(toJsonSafe)); // bigint fields as decimal strings
```

To commit usage with the operation that created it, join the host transaction by passing its
transaction-bound executor to `inTransaction`:

```ts
await executor.transaction(async (tx) => {
  await tx.query("UPDATE import_job SET status = 'done' WHERE id = $1", ["job/43"]);
  await meter
    .inTransaction(tx)
    .forTenant(tenantId)
    .record({ meter: "processed-items", key: "job/43", quantity: 12n });
});
```

Use that same bound client for `total` and `totals` to include pending writes. Passing the root
executor to `inTransaction` throws `TRANSACTION_REQUIRED`.

`record` returns a status for outcomes a caller handles in normal flow and throws
`UsageMeteringError` for the rest:

| Outcome                                                                 | Result                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------- |
| New event                                                               | `{ status: "recorded" }`                       |
| Exact replay of a key                                                   | `{ status: "duplicate" }`                      |
| Correction whose original does not exist (yet) in this tenant and meter | `{ status: "original_missing" }`               |
| Correction whose `occurredAt` differs from its original's               | `{ status: "occurred_at_mismatch" }`           |
| Key already holds a different quantity, time or adjustment target       | throws `UsageMeteringError` `KEY_CONFLICT`     |
| Invalid input                                                           | throws `INVALID_INPUT` with `{ path, reason }` |

```ts
import { isUsageMeteringError } from "@makerkit/usage-metering";

const usage = meter.forTenant(tenantId);
const refund = { meter: "processed-items", key: "correction/44", adjustmentOf: "job/44" };
const { status } = await usage.record({ ...refund, quantity: -1n });
if (status === "original_missing") {
  // "job/44" is not recorded yet: retry this correction, with the same key, once it is.
}

try {
  await usage.record({ meter: "processed-items", key: "job/42", quantity: 9n });
} catch (error) {
  if (!isUsageMeteringError(error, "KEY_CONFLICT")) throw error;
  // "job/42" already holds another quantity. A retry must repeat the stored event.
}
```

Keys are unique within a tenant and meter, and tenant IDs, meters and keys follow the shared
Stack ID rule. A quantity is a nonzero `bigint`. A correction targets an original event, never
another correction. Only a correction may be negative, and the ledger permits corrections that make a
period's net usage negative, so the host keeps control of billing and reconciliation policy. Retry
a correction that returned `original_missing` once its original exists; record corrections with
their own stable keys.

`occurredAt`, `from` and `to` accept a `Date` or an ISO 8601 date-time string such as
`2026-11-01T00:00:00Z`, with at most millisecond precision and a `Z` or `±hh:mm` offset (`T` and `Z` in either case), between years 0001 and 9999 once the offset is applied. Other input throws `INVALID_INPUT` with reason `invalid_instant`, `missing_offset`, `sub_millisecond` or `out_of_range`, the same rules as Booking, so a window never depends on the host time zone. `occurredAt` is stored to the millisecond. When omitted, a
correction takes its original's time, and other events take the time of the `clock` passed to
`createUsageMeter({ store, clock })` or else the database clock; a replay without `occurredAt` matches the stored event whatever its time.

Totals use inclusive-start, exclusive-end instants. `totals` groups by UTC day, returns one entry
per day that intersects the window (zero-filled, oldest first, at most 1,000 days) and labels each
with that day's midnight. An entry for a partial day at either edge counts only the events inside
the window. Late events and corrections update historical totals, so freeze invoice
snapshots in the billing application. Quantities and counts are `bigint`, because a ledger sum can
exceed `Number.MAX_SAFE_INTEGER`; `toJsonSafe` converts a total or a daily entry to strings for
JSON.

## Storage

Whole UTC days are read from a sharded daily rollup that a trigger maintains in the same
transaction as each insert; partial days at the window edges are read from the ledger. Ordinary
SQL inserts into the ledger update the rollup too and must satisfy the correction constraints. The
ledger is append-only. A runtime role needs `SELECT, INSERT` on `event` and `SELECT` on
`daily_usage`; the trigger maintains rollups with owner permissions. Back up both tables and
restore them consistently. Keep events for as long as you need exact partial-day history, replay
deduplication and correction targets; the package provides no online purge.

## Testing

`@makerkit/usage-metering/testing` runs the real migrations on an in-process PGlite database
(install `@electric-sql/pglite` as a dev dependency):

<!-- snippet:reset -->

```ts
import { createTestUsageMeter } from "@makerkit/usage-metering/testing";

const test = await createTestUsageMeter();
const usage = test.meter.forTenant("acme");
// Without `occurredAt`, the event takes the time of `test.clock`, which starts at
// 2026-01-01T00:00:00Z and moves with `test.clock.advance(ms)` or `test.clock.set(instant)`.
await usage.record({ meter: "api", key: "call/1", quantity: 1n });
await usage.total({ meter: "api", from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" });
// { quantity: 1n, events: 1n }
await test.close();
```

PGlite is a single session, so prove concurrency against real PostgreSQL.

## Example

[LLM credit drawdown](examples/README.md) reserves a maximum charge with Limits, then settles the
actual usage in Limits and records it here in one transaction.

## Verification

Run these from the Stack root. The first command builds this package and the workspace packages
it uses, including `@makerkit/limits` for the example suite.

```sh
pnpm exec vp run --filter "@makerkit/usage-metering..." build
pnpm --filter @makerkit/usage-metering test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/usage-metering test:postgres
```

`test:postgres` runs the ledger, preview-upgrade and example suites in uniquely named schemas that
it drops afterwards. It skips with a hint when `STACK_TEST_DATABASE_URL` is unset and fails when
`CI` is set.
