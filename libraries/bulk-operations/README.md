# Makerkit Bulk Operations

![MakerKit Bulk Operations · @makerkit/bulk-operations](../../docs/artwork/bulk-operations/bulk-operations-wide.svg)

Apply an action to a reviewed set of records, resume safely after interruption, and explain what
happened to every record.

`@makerkit/bulk-operations` is a TypeScript ESM package. It stores runs in PostgreSQL through any
`SqlExecutor` from `@makerkit/stack-kit` and includes a batch runner for adapting existing
tables. The [API reports](packages/bulk-operations/api/) describe the public exports.

## Application workflow

A reviewed action such as tagging selected subscribers takes four steps:

1. `snapshot` freezes the selected records into a **run**. In `preview` mode the run waits
   while you show its count to the **starter**, the actor who created it.
2. `confirm` starts the run and enqueues the first **delivery**: a message
   `{ tenantId, runId, done }` on the host's queue.
3. A worker calls `batch` for each delivery. One batch settles a bounded number of **items**
   in one transaction, advances the **checkpoint** `done` and enqueues the next delivery.
4. `report` and `items` return the totals and the **outcome** of every record.

A `queue` run skips the review: `snapshot` starts it and enqueues the first delivery.

The host supplies the selection, authorization and durable dispatch. The
[subscriber-tagging demo](demos/subscriber-tagging/app.mjs) shows the integration, and its
[proof](demos/subscriber-tagging/prove.mjs) exercises concurrent workers and batches sharing a
transaction on real PostgreSQL.

## Host setup

Install the package with `@makerkit/stack-kit` and your PostgreSQL driver. The examples use
`pg`; `@makerkit/stack-kit` also has executors for postgres.js and PGlite.

```sh
pnpm add @makerkit/bulk-operations @makerkit/stack-kit pg
```

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { BulkOperationsService } from "@makerkit/bulk-operations";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { Pool } from "pg";

declare const pool: Pool;
declare const executor: TransactionalSqlExecutor;
declare const bulk: BulkOperationsService<"manual_hold">;
declare const tenantId: string, actorId: string, runId: string;
declare function canTag(tx: SqlExecutor, tenantId: string, actor: string): Promise<boolean>;

// One message from the host's queue, and the queue's own acknowledge and redeliver calls.
interface TagDelivery {
  tenantId: string;
  runId: string;
  done: number;
}
declare const delivery: TagDelivery;
declare function acknowledge(delivery: TagDelivery): Promise<void>;
declare function redeliver(delivery: TagDelivery): Promise<void>;
```

```ts
import { createBulkOperations } from "@makerkit/bulk-operations";
import type { BulkAction } from "@makerkit/bulk-operations";
import { migrations, postgresBulkOperationsStore } from "@makerkit/bulk-operations/postgres";
import { migrate, sql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations, schema: "bulk_operations" });

const tagSubscribers: BulkAction<"manual_hold"> = {
  key: "tag-subscribers",
  version: "1",
  authorize: ({ tx, tenantId, actor }) => canTag(tx, tenantId, actor),
  async mutate({ tx, tenantId, item, refuse }) {
    const { rows } = await tx.query<{ version: string; tagged: boolean; blocked: boolean }>(
      "select version::text, tagged, blocked from subscriber where workspace = $1 and id = $2 for update",
      [tenantId, item.recordId],
    );

    const record = rows[0];
    if (!record) return "refused";

    if (item.expectedVersion !== null && record.version !== item.expectedVersion) return "stale";
    if (record.tagged) return "unchanged";
    if (record.blocked) refuse("manual_hold");

    await tx.query("update subscriber set tagged = true where workspace = $1 and id = $2", [
      tenantId,
      item.recordId,
    ]);

    return "changed";
  },
};

const bulk = createBulkOperations<"manual_hold">({
  store: postgresBulkOperationsStore(executor, { schema: "bulk_operations" }),
  resolveAction: (key, version) =>
    key === tagSubscribers.key && version === tagSubscribers.version ? tagSubscribers : undefined,
  // Enqueue in the transaction that created the run or settled the batch.
  enqueue: ({ tx, tenantId, runId, done }) =>
    tx.query("insert into tag_delivery (workspace, run_id, checkpoint) values ($1, $2, $3)", [
      tenantId,
      runId,
      done,
    ]),
});

const snapshot = await executor.transaction(async (tx) => {
  if (!(await canTag(tx, tenantId, actorId))) throw new Error("Tag permission required");

  return bulk
    .forTenant(tenantId)
    .inTransaction(tx)
    .snapshot({
      runId,
      actorId,
      action: tagSubscribers.key,
      version: tagSubscribers.version,
      mode: "preview",
      maxItems: 50_000,
      selection: sql`select id as record_id, version::text as expected_version
        from subscriber where workspace = ${tenantId} and status = 'active'`,
    });
});

// "created" carries the frozen count. "already_exists" means the run ID was already taken.
if (snapshot.status === "created") console.log(`${snapshot.total} subscribers to review`);
```

1. Apply `migrations` with `migrate` from `@makerkit/stack-kit/sql`, in the `bulk_operations`
   schema or one you choose, and pass the same schema to `postgresBulkOperationsStore`.
2. Derive the tenant and actor from authenticated context and call `forTenant(tenantId)`.
   Authorize snapshot creation, preview confirmation, result reads and operator recovery in the
   host before calling the client.
3. Build the selection with the `sql` tag, so every interpolated value is a bound parameter. It
   projects unique, non-null text `record_id` and nullable text `expected_version`, and filters
   to the authorized tenant. Trusted static text with no values can go through
   `unsafeRawSql(text)` from `@makerkit/stack-kit/sql`; the name marks the trust decision at the
   call site. Never pass user input there.
4. Define a stable action key and revision. The action rechecks authorization inside each batch
   transaction and mutates one record bound to the tenant. Recheck eligibility inside the write
   and check an expected version while locking the record or as a predicate of the write.
5. `enqueue({ tenantId, runId, done, tx })` runs in the same transaction as the run or batch.
   Use `{ tenantId, runId, done }` as the delivery identity; the consumer passes `done` as
   `expectedDone`. Send wake-ups after commit and use your queue's redelivery or recovery sweep
   to pick up durable follow-up jobs.

`createBulkOperations` also accepts `clock` (`{ now(): Date }`) for the run's `createdAt` and
`updatedAt`. Without one the database clock is used.

### Joining a host transaction

`snapshot`, `confirm` and `batch` open their own transaction by default. To join a host
transaction, pass its callback executor to `inTransaction(tx)`. Each joined write runs in a
savepoint. If a mutation or enqueue fails, the write rolls back before the error reaches the
host, even if the host catches it and commits other work. Each item still has its own inner
savepoint. The adapter uses `tx.savepoint()` when available and SQL savepoints otherwise.

The service serializes claim and settlement on the run row. Writes on one connection also
share a savepoint stack, so they queue on the executor's `[sqlSession]` identity from
`@makerkit/stack-kit/sql`. Stack adapters supply it. Custom executors need one object per
connection. Joined writes without that identity throw `UNIDENTIFIED_SESSION`.

Prefer passing the transaction executor directly. Wrappers must forward `[sqlSession]` and
the driver's `savepoint` method when available. With postgres.js, a wrapper that drops
`savepoint` causes a failed SQL statement to abort the host transaction even after a SQL
rollback to the savepoint. Wait for all writes to settle before committing or running
unrelated work on the connection. Independently bundled copies of this package have separate
queues, so await one copy's writes before using another on the same transaction.

Use an action or enqueue callback's `tx` only inside that callback. Retry with the host
transaction's executor. Starting a bulk write with the callback's `tx` throws `NESTED_BATCH`.
Using a wrapper or another executor on the same connection inside that callback would queue
the write behind itself and hang. Have authorization changes share the same locks as the
action's permission check. Keep lock order consistent across confirmation and recovery.

## Selections and results

| Mode      | When candidates are frozen | When execution starts                                                             |
| --------- | -------------------------- | --------------------------------------------------------------------------------- |
| `queue`   | At the snapshot call       | The same transaction enqueues the first delivery                                  |
| `preview` | Before review              | `confirm` by the starter changes state and enqueues the first delivery atomically |

The cap and candidate set use one PostgreSQL statement. A selection over its cap throws
`TOO_MANY_ITEMS` and creates neither a run nor items. Confirmation never reevaluates filters,
so a new match stays out of a frozen selection.

Choose a stable run ID for each snapshot request and keep it when retrying: an occupied ID
returns `{ status: "already_exists" }` and changes nothing, so the original items and first
delivery survive a retry. Recover a lost response with `report({ runId })`. Treat ID reuse for a
different request as a conflict.

`confirm({ runId, actorId })` returns `{ status: "confirmed" }`, or
`{ status: "already_confirmed" }` when the run already started. It throws `NOT_FOUND` for a run
that does not exist in the tenant, and `FORBIDDEN` when the actor did not start the run.

```ts
import { isBulkOperationsError } from "@makerkit/bulk-operations";

const client = bulk.forTenant(tenantId);

// On the review screen, show the frozen count.
const preview = await client.report({ runId });
console.log(`Tag ${preview.total} subscribers?`);

// When the starter accepts:
try {
  const { status } = await executor.transaction(async (tx) => {
    if (!(await canTag(tx, tenantId, actorId))) throw new Error("Tag permission required");
    return client.inTransaction(tx).confirm({ runId, actorId });
  });
  // "confirmed" enqueued the first delivery. "already_confirmed" enqueued nothing.
  console.log(status);
} catch (error) {
  if (isBulkOperationsError(error, "FORBIDDEN")) {
    console.warn("Only the actor who started the run can confirm it");
  } else if (isBulkOperationsError(error, "NOT_FOUND")) {
    console.warn("This workspace has no such run");
  } else throw error;
}
```

| Item outcome | Meaning                                                            |
| ------------ | ------------------------------------------------------------------ |
| `changed`    | The mutation committed                                             |
| `unchanged`  | The action made no change, for example the tag was already present |
| `refused`    | The action cannot change this record                               |
| `stale`      | The current record differs from the reviewed version               |
| `null`       | No batch has settled this record yet                               |

Returning a non-change rolls back the item's savepoint. Call `refuse(code)` for a row-local
refusal with a stable code; `createBulkOperations<"manual_hold" | ...>()` types the codes, so a
typo fails to compile. Unexpected errors abort the batch, including earlier writes in that
batch. Keep transactional writes inside the supplied `tx`. Use the host's durable outbox for
effects that leave PostgreSQL.

An action may also define `prepareItems({ tx, tenantId, runId, items })`. It runs once per batch
before the first item, for example to load the batch's records in one query.

## Workers

A worker takes one delivery and calls `batch` with the delivery's `done` as `expectedDone`.
`batchSize` is the most items one call settles.

```ts
const startedAt = Date.now();

const result = await bulk.forTenant(delivery.tenantId).batch({
  runId: delivery.runId,
  expectedDone: delivery.done,
  batchSize: 500,
  // Stop starting items after 20 seconds. Items already settled still commit.
  canWork: () => Date.now() - startedAt < 20_000,
});

switch (result.status) {
  case "more": // The next delivery was enqueued in the batch's transaction.
  case "done":
  case "idle":
    await acknowledge(delivery);
    break;
  case "retry":
    await redeliver(delivery);
    break;
  case "failed":
    console.warn(`Run ${delivery.runId} stopped after ${result.done} items: ${result.code}`);
    await acknowledge(delivery);
    break;
}
```

`batch({ runId, expectedDone, batchSize, canWork? })` returns:

| `status` | Meaning                                                                               |
| -------- | ------------------------------------------------------------------------------------- |
| `more`   | Items settled and the next delivery was enqueued at checkpoint `done`.                |
| `done`   | The last items settled.                                                               |
| `idle`   | The run is not running at this checkpoint, for example a duplicate delivery.          |
| `retry`  | No time to make progress; nothing changed. Redeliver the same checkpoint.             |
| `failed` | The action revision is unavailable or the starter lost permission; the run `stopped`. |

`more` and `done` also carry the new checkpoint `done` and `items`, the records this batch
settled as `{ recordId, outcome, code }`. `failed` carries `done` and a `code`:
`action_unavailable` or `permission_revoked`. If `batch` throws, its writes rolled back and the
checkpoint did not move, so redeliver the same delivery.

A duplicate delivery waits for the run lock and then checks the checkpoint. If the earlier
attempt committed, the duplicate is idle. If it rolled back, the same delivery can resume. Each
successful partial batch enqueues the next checkpoint with its mutations and progress. The host
sets batch size and deadline: `canWork` controls when the runner starts another item, and
PostgreSQL timeouts bound waits already in progress. Retries belong to the host's queue; the
service does not schedule them.

For deadline-bound deliveries, set transaction-local timeouts before calling `batch`. Choose
positive timeouts from the worker's remaining budget, with a shorter lock timeout to leave time
for cleanup.

```ts
const lockTimeoutMs = 2_000;
const statementTimeoutMs = 10_000;
const result = await executor.transaction(async (tx) => {
  await tx.query(
    "select set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true)",
    [`${lockTimeoutMs}ms`, `${statementTimeoutMs}ms`],
  );
  return bulk
    .forTenant(delivery.tenantId)
    .inTransaction(tx)
    .batch({ runId: delivery.runId, expectedDone: delivery.done, batchSize: 500 });
});
console.log(result.status);
```

On a lock or statement timeout, the transaction rolls back; retry the original checkpoint.
Acknowledge the delivery after commit.

### Stopped runs and cancellation

A batch stops the run when `resolveAction` no longer returns the stored key and revision
(`action_unavailable`) or the action's `authorize` returns `false` (`permission_revoked`). Keep
previous action revisions available while their runs should continue.

A stopped run is final. Its unsettled items stay visible with a `null` outcome, and later
deliveries return `idle`.

The client has no cancel method. A `preview` run that is never confirmed never executes. To
cancel a running run, have the action's `authorize` return `false` for it. `authorize` receives
the `runId`, so it can read a cancellation flag the host keeps. The next batch stops the run
with `permission_revoked`. Items settled before that stay settled.

## Reports

`report({ runId })` returns the run's aggregate state. It throws `NOT_FOUND` for a run that does
not exist in the tenant.

| Field                                           | Meaning                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------ |
| `status`                                        | `preview`, `running`, `done` or `stopped`                                |
| `code`                                          | `action_unavailable` or `permission_revoked` when `stopped`, else `null` |
| `total`, `done`, `remaining`                    | Items selected, settled and still pending                                |
| `changed`, `unchanged`, `refused`, `stale`      | Settled items by outcome                                                 |
| `createdAt`, `updatedAt`                        | ISO 8601 UTC strings                                                     |
| `runId`, `action`, `version`, `actorId`, `mode` | The values given to `snapshot`                                           |

`items({ runId, limit?, cursor? })` pages the record IDs, expected versions, outcomes and refusal
codes in record ID order and returns `{ items, nextCursor }`. `limit` is 1 to 1,000 and defaults
to 100. A run that does not exist in the tenant yields an empty page.

```ts
const client = bulk.forTenant(tenantId);

const report = await client.report({ runId });
console.log(
  `${report.status}: ${report.changed} tagged, ${report.unchanged} already tagged, ` +
    `${report.refused} refused, ${report.stale} stale, ${report.remaining} remaining`,
);

let cursor: string | null = null;
do {
  const page = await client.items({ runId, limit: 500, cursor });
  for (const item of page.items) {
    // `code` is the value passed to refuse(), or null when the action returned "refused".
    if (item.outcome === "refused") console.log(item.recordId, item.code ?? "not eligible");
  }
  cursor = page.nextCursor;
} while (cursor !== null);
```

Reports describe committed state at each read. For a consistent export, read `report` and every
`items` page through `inTransaction(tx)` with one `REPEATABLE READ` transaction, so every page
sees one snapshot.

Hosts own job recovery, retention and deletion. When retiring a terminal run, delete its rows
from `item` before its row in `run`. When recovering a running run after exhausting delivery
retries, reissue the current checkpoint, the report's `done`, through the host queue's recovery
API.

## Running batches on your own tables

`executeBatch` is the runner behind `batch`. Use it when runs and items live in tables you
already have. Call it inside an open transaction with a `BatchStore` you write:

| Method                            | Contract                                                                                                                     |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `claim()`                         | Returns the run as `{ action, version, actorId, status, done, total }`, or `null`. Locks the run until the transaction ends. |
| `pending(limit)`                  | Returns the next `limit` unsettled items as `{ recordId, expectedVersion }`.                                                 |
| `savepoint(work)`                 | Runs `work(tx)` in a savepoint and rolls its writes back when `work` throws.                                                 |
| `settle({ items, status, code })` | Stores each item's `outcome` and `code`, and the run's `status` (`running`, `done` or `stopped`) and stop `code`.            |

`prepare(run)` decides whether the run may continue: return `{ status: "stopped", code }` or
`{ status: "ready", mutate }`. `mutate(tx, item)` returns an outcome. For a coded refusal, throw
`new RefuseItem(code)`. `enqueue(done)` stores the next delivery in the same transaction.
`executeBatch` returns the same result as `batch`. If it throws, roll the transaction back.

<!-- snippet:preamble -->

```ts
import type { BatchStore } from "@makerkit/bulk-operations";

// The host's BatchStore over its own run and item tables, bound to one transaction.
declare function tagRunStore(tx: SqlExecutor, run: TagDelivery): BatchStore<SqlExecutor>;
```

```ts
import { executeBatch } from "@makerkit/bulk-operations";

const result = await executor.transaction((tx) =>
  executeBatch<SqlExecutor>({
    store: tagRunStore(tx, delivery),
    expectedDone: delivery.done,
    batchSize: 500,
    prepare: async (run) =>
      (await canTag(tx, delivery.tenantId, run.actorId))
        ? {
            status: "ready",
            async mutate(itemTx, item) {
              const { rows } = await itemTx.query(
                "update subscriber set tagged = true where workspace = $1 and id = $2 and not tagged returning id",
                [delivery.tenantId, item.recordId],
              );
              return rows.length > 0 ? "changed" : "unchanged";
            },
          }
        : { status: "stopped", code: "permission_revoked" },
    enqueue: (done) =>
      tx.query("insert into tag_delivery (workspace, run_id, checkpoint) values ($1, $2, $3)", [
        delivery.tenantId,
        delivery.runId,
        done,
      ]),
  }),
);
console.log(result.status);
```

## Errors

Every error the library raises is a `BulkOperationsError` with a stable `code`; match it with
`isBulkOperationsError(error, code)`. Errors thrown by your action, by `enqueue` or by the
database driver pass through unchanged.

| Code                   | When                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`        | An argument failed validation; `details` holds `{ path, reason }`.                                                                    |
| `NOT_FOUND`            | `confirm` or `report` named a run that does not exist in the tenant.                                                                  |
| `FORBIDDEN`            | `confirm` was called by an actor who did not start the run.                                                                           |
| `TOO_MANY_ITEMS`       | The selection matched more than `maxItems` records. Nothing was created.                                                              |
| `TRANSACTION_REQUIRED` | `inTransaction` got a pool or root executor instead of a transaction's callback executor, or an unbound write has no `transaction()`. |
| `UNIDENTIFIED_SESSION` | A joined write ran on an executor without a `[sqlSession]` identity.                                                                  |
| `NESTED_BATCH`         | A bulk write was started with the `tx` handed to an action or enqueue callback.                                                       |
| `STATE_MISMATCH`       | Stored state disagrees with the operation, or an action returned an unknown outcome. Roll the transaction back.                       |

## Testing

`@makerkit/bulk-operations/testing` runs the real migrations on an in-process PGlite database
and records deliveries. It needs the optional peer `@electric-sql/pglite`.

<!-- snippet:reset -->

```ts
import { createTestBulkOperations } from "@makerkit/bulk-operations/testing";
import { sql } from "@makerkit/stack-kit/sql";

const { service, executor, deliveries, close } = await createTestBulkOperations({
  resolveAction: () => ({
    key: "archive-invoices",
    version: "1",
    authorize: async () => true,
    async mutate({ tx, item }) {
      const { rows } = await tx.query(
        "update invoice set archived = true where id = $1 and not archived returning id",
        [item.recordId],
      );
      return rows.length > 0 ? "changed" : "unchanged";
    },
  }),
});
await executor.query(
  "create table invoice (id text primary key, archived boolean not null default false)",
  [],
);
await executor.query("insert into invoice values ('inv_1', false), ('inv_2', true)", []);

const client = service.forTenant("acme");
await client.snapshot({
  runId: "archive-q1",
  actorId: "user_1",
  action: "archive-invoices",
  version: "1",
  mode: "queue",
  maxItems: 10,
  selection: sql`select id as record_id, null::text as expected_version from invoice`,
});
// deliveries: [{ tenantId: "acme", runId: "archive-q1", done: 0 }]

const result = await client.batch({
  runId: "archive-q1",
  expectedDone: deliveries[0]?.done ?? 0,
  batchSize: 10,
});
const report = await client.report({ runId: "archive-q1" });
console.log(result.status, report.changed, report.unchanged); // "done" 1 1
await close();
```

The helper takes `resolveAction` (default: no action), `clock` and `schema`, and returns
`service`, `store`, `executor`, `deliveries` and `close`.

## Build and verify

Run these commands from this library's directory inside Stack, with the Node and pnpm versions
pinned at the Stack root.

```sh
pnpm install --frozen-lockfile
pnpm ready
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack BULK_PROOF_ROWS=1500 pnpm test:postgres
```

`pnpm ready` builds, checks, runs the unit tests and the API report check, and installs the
packed tarball into a fresh directory to check its public exports. `pnpm test:postgres` runs
the PostgreSQL suite (the preview upgrade and selection binding) and then the
[subscriber-tagging proof](demos/subscriber-tagging/prove.mjs), which installs the tarball and a
PostgreSQL driver into a fresh directory and uses only public exports. Both use uniquely named
schemas on a disposable loopback server and drop them afterwards. They skip with a hint when
`STACK_TEST_DATABASE_URL` is unset and fail when `CI` is set. The proof selects 50,000
subscribers by default; `BULK_PROOF_ROWS=1500` makes a shorter run.
