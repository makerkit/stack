# Makerkit Limits

![MakerKit Limits · @makerkit/limits](../../../../docs/artwork/limits/limits-wide.svg)

Enforce numeric caps in TypeScript. Use your existing counters or the PostgreSQL ledger for
immediate charges, reservations, settlement and release. The host authenticates the tenant and
decides feature access, using its own policy or
[`@makerkit/entitlements`](../../../entitlements/README.md). Pass the resulting caps to Limits. For
a separate history of billable events and corrections, use
[`@makerkit/usage-metering`](../../../usage-metering/README.md).

```sh
pnpm add @makerkit/limits @makerkit/stack-kit pg
```

## Set up

Apply the migrations once, then build one service. The ledger lives in the `limits` schema unless
you pass the same `schema` to `migrate` and to `postgresLimitsStore(executor, { schema })`.

<!-- snippet:preamble -->

```ts
import { createLimits, windows } from "@makerkit/limits";
import { migrations, postgresLimitsStore } from "@makerkit/limits/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

declare const tenantId: string; // from the authenticated session

const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await migrate({ executor, migrations });

const limits = createLimits({
  allowances: [{ source: "pro plan", limits: { pages: 500 } }],
  store: postgresLimitsStore(executor),
  meters: { pages: { window: windows.calendarMonth("America/New_York") } },
});
```

Each meter enforces the allowance with its name, so the settings page and the write path read the
same cap. Sources are ordered: the first one that sets a key wins, and an explicit `null` cap is
unlimited. A key no source sets falls back to `{ cap: 0, source: "unset" }`; pass `fallback` to
change it. Sources can be a callback that receives `{ tenantId, key, executor }` and reads the
tenant's plan, from SQL if needed: inside a meter mutation `executor` is the ledger transaction,
after the meter lock.

```ts
const limits = createLimits({
  // `current` is the ledger transaction during a meter mutation and the store's executor for
  // `availability()`. `allowance()` outside a transaction passes `null`.
  allowances: async ({ tenantId, executor: current }) => {
    const { rows } = await (current ?? executor).query<{ plan: string; pages: number | null }>(
      "SELECT plan, pages FROM tenant_plan WHERE tenant_id = $1",
      [tenantId],
    );
    return rows.map((row) => ({ source: row.plan, limits: { pages: row.pages } }));
  },
  fallback: { cap: 50, source: "free tier" },
  store: postgresLimitsStore(executor),
  meters: { pages: { window: windows.calendarMonth("America/New_York") } },
});
```

To derive the caps from plans, trials and overrides, see
[enforcing a usage allowance](../../../entitlements/README.md#enforcing-a-usage-allowance) in
Entitlements.

## Use

```ts
const tenant = limits.forTenant(tenantId);
await tenant.allowance("pages"); // { cap: 500, source: "pro plan" }

// For display. Each mutation checks capacity again.
const pages = tenant.meter("pages");
await pages.availability();
// { scope: "tenant", cap: 500, source: "pro plan", used: 0, left: 500,
//   windowStart: "2026-12-01T05:00:00.000Z", resetsAt: "2027-01-01T05:00:00.000Z" }

// Known cost: charge now. Replaying the key charges nothing more.
await pages.record({ key: "import-42", quantity: 3 }); // { status: "settled", key: "import-42" }
await pages.record({ key: "import-42", quantity: 3 });
// { status: "duplicate", key: "import-42", state: "settled" }
```

`meter("pages")` accepts only the meter names you declared, so a typo does not compile.

When the cost is known only after the work, reserve the maximum, then settle what was used or
release the hold:

```ts
import { isLimitsError } from "@makerkit/limits";

async function crawl(jobId: string, fetchPages: (maxPages: number) => Promise<number>) {
  const pages = limits.forTenant(tenantId).meter("pages");

  try {
    // Hold the most the job can use. Unsettled, the hold stops counting after 15 minutes.
    const admission = await pages.reserve({ key: jobId, quantity: 50, holdMs: 15 * 60_000 });
    // Only a fresh `held` result authorizes the work. A `duplicate` is a retry of a request
    // that was already admitted, and holds nothing new.
    if (admission.status !== "held") return;
  } catch (error) {
    if (!isLimitsError(error, "LIMIT_REACHED")) throw error;
    console.warn(error.details); // { scope: "tenant", cap: 500, left: 12 }
    return;
  }

  let fetched: number;
  try {
    fetched = await fetchPages(50);
  } catch (error) {
    await pages.release({ key: jobId }); // Nothing was used: { status: "released" }
    throw error;
  }
  await pages.settle({ key: jobId, quantity: fetched }); // { status: "settled" }
}
```

| Call      | Results                                                                                                                                                               | Throws                                                              |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `reserve` | `{ status: "held", key }`; a replayed key returns `{ status: "duplicate", key, state }` with `state` `held`, `settled`, `released` or `expired`                       | `LIMIT_REACHED`, `KEY_CONFLICT` (key reused for another request)    |
| `record`  | `{ status: "settled", key }` or `{ status: "duplicate", key, state: "settled" }`                                                                                      | `LIMIT_REACHED`, `KEY_CONFLICT`                                     |
| `settle`  | `{ status: "settled" }`, `{ status: "already_settled", late }`, `{ status: "already_released" }`, or `{ status: "expired", recorded: true }` when the hold had lapsed | `KEY_CONFLICT` (already settled with another quantity), `NOT_FOUND` |
| `release` | `{ status: "released" }`, `{ status: "already_released" }`, `{ status: "already_settled" }`                                                                           | `NOT_FOUND`                                                         |

Refusals are `LimitsError`s with a stable `code`; test them with `isLimitsError(error, code)`.
`LIMIT_REACHED` carries `details: { scope, cap, left }`. Invalid input throws `INVALID_INPUT`
with `details: { path, reason }` before any write. Tenant IDs, meter names and request keys follow
the shared Stack ID rule (1–255 characters, no control characters); quantities are safe integers
that fit a PostgreSQL `integer`, at least 1 for `reserve` and `record` and at least 0 for `settle`.

Settlement records what was measured. It is not checked against the cap, may exceed the reserved
quantity and always lands in the reservation's window, even after the window rolled over.

An abandoned hold needs no cleanup job: it stops counting against capacity at its expiry instant,
`holdMs` after the reservation. Replaying its key then returns `duplicate` with state `expired`
and holds nothing, so retry the work under a new key. Settling after the hold expired still
records the usage: the row is flagged `late` and the result is
`{ status: "expired", recorded: true }`, so measured usage is never dropped.

A released key stays released. Request keys are unique per tenant and meter across windows and
stay reserved for as long as their rows exist; keep them for at least your maximum retry horizon.

## Windows

`windows.calendarMonth(timeZone)` starts each month at local midnight on the 1st in an IANA time
zone, so its length follows daylight saving time. `windows.fixed(ms)` makes back-to-back windows
aligned to the Unix epoch, such as `windows.fixed(86_400_000)` for UTC days. A window can also be
any deterministic function from an instant to `{ start, end }`, two `Date`s with an inclusive start
and an exclusive end. The period must contain the instant; otherwise the operation throws
`INVALID_INPUT`.

## Transactions

Each mutation runs in its own READ COMMITTED transaction and holds a per-tenant, per-meter
advisory lock. Concurrent callers on one tenant's meter wait for that lock, so each checks its key
and the remaining capacity after the previous caller committed: two requests racing for the last
units cannot both be admitted, and the loser throws `LIMIT_REACHED`.

To commit an admission with other work, such as enqueueing the job, join the host
transaction:

```ts
await executor.transaction(async (tx) => {
  const pages = limits.inTransaction(tx).forTenant(tenantId).meter("pages");
  const admission = await pages.reserve({ key: "crawl-8", quantity: 50, holdMs: 900_000 });
  if (admission.status === "held") {
    await tx.query("INSERT INTO crawl_job (tenant_id, id) VALUES ($1, $2)", [tenantId, "crawl-8"]);
  }
});
```

A refusal throws, so the host transaction rolls back with it.

Mutations on one joined transaction run one after another, even through separate wrappers. Stack adapters supply
`[sqlSession]` from `@makerkit/stack-kit/sql`. Wrappers must forward it and custom executors
must share one object per connection. Joined mutations without that identity throw
`UNIDENTIFIED_SESSION`. Independently bundled copies of Limits have separate queues.
Await one copy's mutations before using another on the same transaction.

If the host takes its own locks, such as a billing policy lock, take them before the meter lock
on every path.

Mutations throw `UNSUPPORTED_ISOLATION` outside READ COMMITTED. The lock is taken after the
transaction's first snapshot, so under REPEATABLE READ a waiting writer would read a stale
capacity and over-admit.

By default the ledger uses the database clock, read after taking the lock. Pass `clock` to
`createLimits` to inject one.

## Testing

`@makerkit/limits/testing` runs the real migrations on an in-process PGlite database (install
`@electric-sql/pglite` as a dev dependency) with a fake clock:

<!-- snippet:reset -->

```ts
import { windows } from "@makerkit/limits";
import { createTestLimits } from "@makerkit/limits/testing";

const test = await createTestLimits({
  allowances: [{ source: "plan", limits: { pages: 10 } }],
  meters: { pages: { window: windows.calendarMonth("UTC") } },
});
const pages = test.limits.forTenant("acme").meter("pages");
await pages.reserve({ key: "job", quantity: 4, holdMs: 60_000 });
test.clock.advance(60_000);
await pages.settle({ key: "job", quantity: 4 }); // { status: "expired", recorded: true }
await test.close();
```

PGlite is a single session, so prove concurrency against real PostgreSQL.

## Existing usage tables

Hosts that keep their own counters can reuse the decision helpers. Run each helper in the
transaction that locks the read and owns the write. Without `store` and `meters`, `createLimits`
only resolves allowances.

```ts
import { admitUsage, createLimits } from "@makerkit/limits";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const policy = createLimits({ allowances: [{ source: "pro plan", limits: { seats: 10 } }] });

/** Adds a member inside the host transaction `tx`. Throws `LIMIT_REACHED` when the team is full. */
async function addMember(tx: SqlExecutor, tenantId: string, userId: string) {
  // Serialize this tenant's seat changes, so the count below cannot go stale.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`seats:${tenantId}`]);
  const { cap } = await policy.forTenant(tenantId).allowance("seats");
  await admitUsage({
    quantity: 1,
    read: async () => {
      const { rows } = await tx.query<{ used: number }>(
        "SELECT count(*)::int AS used FROM member WHERE tenant_id = $1",
        [tenantId],
      );
      return [{ scope: "team", cap, used: rows[0]?.used ?? 0 }];
    },
    commit: () =>
      tx.query("INSERT INTO member (tenant_id, user_id) VALUES ($1, $2)", [tenantId, userId]),
  });
}
```

| Helper                                        | Behavior                                                                                                                                                                                                          |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `admitUsage({ quantity, read, commit })`      | `read` returns capacities `{ scope, cap, used }` in precedence order. Throws `LIMIT_REACHED` for the first one that cannot admit `quantity`; otherwise calls `commit` and returns its value.                      |
| `recordUsage({ quantity, cap, commit })`      | For a counter whose write enforces the cap. Throws `LIMIT_REACHED` when `quantity` exceeds `cap` or `commit` resolves `undefined` because the guarded write matched no row. Pass `refuse` to build another error. |
| `applySettlement({ quantity, read, commit })` | `read` returns the recorded quantity and `commit(delta)` receives the actual quantity minus the recorded one. Returns `{ status: "settled", delta }`; throws `NOT_FOUND` when `read` returns `null`.              |
| `resolveAllowance(key, sources, fallback)`    | The `{ cap, source }` of the first source that sets `key`, or the fallback.                                                                                                                                       |
| `remaining(capacity)`                         | `{ scope, cap, left }`, or `null` for an unlimited capacity.                                                                                                                                                      |
| `tightestCapacity(capacities)`                | The bounded capacity with the least left, or `null` when all are unlimited.                                                                                                                                       |

## Storage contract

The ledger keeps one `reservation` row per tenant, meter and request key, and the settled total
per window in `settled_usage`, maintained in the same statement as the ledger write. Keep the
settled total when pruning old request rows, and reconcile it after a manual ledger repair.
`migrations` is a Stack `MigrationSet`: see [`@makerkit/stack-kit`](../../../stack-kit/README.md) for `plan`, `checkSchema` and
`renderSql`.
