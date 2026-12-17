# Makerkit Imports

![MakerKit Imports · @makerkit/imports](../../docs/artwork/imports/imports-wide.svg)

A TypeScript SDK for one-way CSV migrations into a PostgreSQL application. Map exports, preview changes, execute resumable batches, and reconcile every CSV record. Its only runtime dependency is [`@makerkit/stack-kit`](../stack-kit/README.md). The examples use Node.js and `pg`.

| Entry point                   | Contents                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------- |
| `@makerkit/imports`           | `createImports`, `defineImport`, `ImportsError`, `isImportsError`, the types |
| `@makerkit/imports/postgres`  | `postgresImportsStore(executor, { schema })` and `migrations`                |
| `@makerkit/imports/migration` | Helpers for a host-owned ledger that drives many import runs (see below)     |
| `@makerkit/imports/testing`   | `createTestImports()`: the real tables on in-process PGlite                  |

## Application workflow

Stage the export once, preview the planned changes, and require authorization before dispatching the first batch. Pass the checkpoint returned by `runBatch` into the next delivery and retain the run ID to resume after a restart.

## Adopt it

1. Install `@makerkit/imports`, `@makerkit/stack-kit` and your PostgreSQL driver. Apply the tables with `migrate` from `@makerkit/stack-kit/sql`. They go in the schema `imports` unless you pass another; `renderSql` prints the same SQL for an external migration tool.
2. Declare your entities, CSV headers, external keys and links with `defineImport`. Use a distinct entity identifier for each source key namespace. Bump the definition revision when host transforms, validation or comparison behavior changes.
3. Implement the [host callbacks](examples/host.ts) with your authorization and domain services. Each callback receives `tx`, the `SqlExecutor` of the engine's transaction: run the host's reads and writes on it. Use database uniqueness for external keys, including tenant scope.
4. Stage the files from byte streams. Ask for a preview, page through rejected rows or look one up by its source address, then approve the run explicitly in your host before issuing its first batch.

The host supplies four callbacks:

| Callback    | When it runs                                                           | What it returns                                                                                                                                                                        |
| ----------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorize` | First in every operation's transaction                                 | `true` to allow. See [Tenancy and authorization](#tenancy-and-authorization).                                                                                                          |
| `lookup`    | For each row's target and each linked parent, at preview and at commit | The record's `{ id, revision }`, or `null` when it does not exist. When `phase` is `commit`, lock the record until the transaction ends.                                               |
| `inspect`   | For each row, at preview and again at commit                           | `{ action }` with `create` when `current` is `null`, or `update` or `unchanged` when it is not. To refuse the row, `{ action: "rejected", reason, field? }` with your own stable code. |
| `write`     | At commit, for rows to create or update                                | The written record's `{ id, revision }`. An update keeps the `id`. Throwing rolls the batch back.                                                                                      |

The examples call this host code:

<!-- snippet:preamble -->

```ts
import type { ImportActor, ImportHost, ImportOperation } from "@makerkit/imports";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

declare const tenantId: string, actorId: string, runId: string;
declare function canImport(
  tx: SqlExecutor,
  actor: ImportActor,
  operation: ImportOperation,
): Promise<boolean>;
declare function saveRecord(
  tx: SqlExecutor,
  input: { entity: string; key: string; values: Record<string, string> },
): Promise<{ id: string; revision: string }>;
/** The client and executor the first example builds, and a host for tests. */
declare const imports: import("@makerkit/imports").ImportsClient;
declare const executor: TransactionalSqlExecutor;
declare const testHost: ImportHost;
```

```ts
import { createReadStream } from "node:fs";
import pg from "pg";
import { createImports, defineImport } from "@makerkit/imports";
import { migrations, postgresImportsStore } from "@makerkit/imports/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await migrate({ executor, migrations, schema: "imports" });

const definition = defineImport({
  revision: "crm-v1",
  entities: {
    customers: {
      externalKey: "Account ID",
      columns: { name: "Account Name" },
    },
    contacts: {
      externalKey: "Contact ID",
      columns: { email: "Email Address" },
      links: { account: { entity: "customers", column: "Account ID" } },
    },
  },
});

const host: ImportHost<typeof definition> = {
  authorize: async ({ actor, operation, tx }) =>
    (await canImport(tx, actor, operation)) || { allowed: false, reason: "not_an_importer" },
  async lookup({ tx, tenantId, identity, phase }) {
    const { rows } = await tx.query<{ id: string; revision: string }>(
      `select id::text, revision::text from crm_records
       where tenant_id = $1 and entity = $2 and external_key = $3
       ${phase === "commit" ? "for update" : ""}`,
      [tenantId, identity.entity, identity.key],
    );
    return rows[0] ?? null;
  },
  async inspect(row) {
    // Narrowing on `entity` types `values` and `links` from the definition.
    if (row.entity === "contacts" && !row.values.email.includes("@")) {
      return { action: "rejected", reason: "INVALID_EMAIL", field: "email" };
    }
    return { action: row.current ? "update" : "create" };
  },
  write: ({ tx, identity, values }) => saveRecord(tx, { ...identity, values }),
};

const store = postgresImportsStore(executor, { schema: "imports" });
// Both come from the authenticated session, never from the request body.
const imports = createImports({ store, definition, host }).forTenant(tenantId, { actorId });

const staged = await imports.stage(runId, [
  { file: "accounts.csv", entity: "customers", bytes: createReadStream("accounts.csv") },
  { file: "contacts.csv", entity: "contacts", bytes: createReadStream("contacts.csv") },
]);
console.log(staged.rows); // CSV records staged, headers excluded

// Row counts by predicted action: { create, update, unchanged, rejected }.
const preview = await imports.preview(runId);
console.log(preview);

// Once the host has approved the run, apply one batch per delivery.
const { checkpoint } = await imports.report(runId);
const next = await imports.runBatch({ runId, checkpoint, size: 100 });
if (next.status === "failed") console.warn(next.diagnostic.source);
```

`runBatch` returns one of:

| `status`   | Fields                     | Meaning                                                                                        |
| ---------- | -------------------------- | ---------------------------------------------------------------------------------------------- |
| `running`  | `checkpoint`               | The batch committed and rows remain. Deliver the next batch with this checkpoint.              |
| `complete` | `checkpoint`               | Every row has a result. Repeating any delivery returns this again.                             |
| `failed`   | `checkpoint`, `diagnostic` | A host callback threw, so the batch rolled back. `diagnostic.source` names the row when known. |
| `stale`    | `current`                  | Another delivery already moved the run. Continue from `current` or stop.                       |

`size` is 1 to 1000. To start a run or resume it after a restart, read `report(runId).checkpoint` and deliver a batch for it. [Driving batches from a queue](#driving-batches-from-a-queue) shows a worker step.

## Reports and receipts

```ts
// Totals and a page of receipts from one snapshot, for a progress view.
const page = await imports.reportPage({ runId, limit: 50 });
console.log(page.report.status, page.report.checkpoint, page.report.counts);

// Poll with the last version. `report` is null while the run is unchanged.
const poll = await imports.reportPage({ runId, limit: 50, ifReportVersion: page.version });
if (poll.report) console.log(poll.report.counts.pending, "rows pending");

// Every receipt, page by page.
let cursor: string | null = null;
do {
  const receipts = await imports.rows({ runId, cursor, limit: 500 });
  for (const receipt of receipts.items) {
    if (receipt.result.outcome === "rejected") {
      console.log(receipt.source.file, receipt.source.row, receipt.result.diagnostic.code);
    }
  }
  cursor = receipts.nextCursor;
} while (cursor);

// One CSV record by its address. Record 1 is the header, so the first data row is 2.
const first = await imports.row({ runId, file: "contacts.csv", row: 2 });
console.log(first?.preview, first?.result);

// An audit of the counters against every stored receipt.
const audit = await imports.reconcile(runId);
if (audit.status === "drifted") console.error("Receipts do not match the report");
```

`report(runId)` returns the run's durable summary:

| Field        | Meaning                                                                             |
| ------------ | ----------------------------------------------------------------------------------- |
| `status`     | `staged`, `ready` (previewed), `running`, `failed` or `complete`                    |
| `checkpoint` | The number of rows with a committed result. Pass it to the next `runBatch`.         |
| `attempts`   | Batches attempted so far, failed ones included                                      |
| `diagnostic` | `{ code: "BATCH_ROLLED_BACK", source }` while the run is `failed`, otherwise `null` |
| `source`     | The number of staged rows                                                           |
| `counts`     | `{ created, updated, unchanged, rejected, pending }`                                |
| `reconciles` | Whether `counts` adds up to `source`                                                |

`rows({ runId, limit, cursor })` pages the receipts with an opaque cursor and returns `{ items, nextCursor }`. `limit` is 1 to 1000 and defaults to 100. `row({ runId, file, row })` addresses a CSV record directly and returns `null` when the run has no such record. Record 1 is the header, and a quoted multiline value remains part of one record. Diagnostics identify a row or field without echoing its contents.

Each receipt holds `ordinal`, `source: { file, row }`, `entity`, `preview` and `result`. `preview` is `null` until the run is previewed. `result` is `{ outcome: "pending" }` until the row's batch commits, then `created`, `updated` or `unchanged` with the `target` record, or `rejected` with a `diagnostic`.

Use `reportPage({ runId, limit, cursor })` when a dashboard needs counters and a page of receipts from the same checkpoint. Progress counters commit with each batch. A single PostgreSQL statement reads the counters and the requested receipts at the same checkpoint without locking the run. Pass the previous response's opaque `version` as `ifReportVersion`. When the run is unchanged the SDK returns `report: null` and the requested receipts, so retain the previous report.

The report's `reconciles` flag checks its summary counters. For an audit that compares those counters and the checkpoint with every stored receipt, call `reconcile(runId)`. It returns `{ status: "reconciled" | "drifted" }` from one snapshot and scans the full run, so keep it out of the polling path.

## Tenancy and authorization

`forTenant(tenantId, { actorId })` takes the tenant and the actor from your authenticated server context, never from request input such as a form field or a CSV value. Unlike the other Stack libraries, whose calls each carry an actor, Imports takes it once here because its methods address runs, not actors. `actorId` is required and follows the shared ID rule, so a missing or malformed one throws `INVALID_INPUT` with `details: { path: "actorId", reason }`.

The host's `authorize` receives `{ actor: { tenantId, actorId }, operation, runId, tx }`. It runs first inside the operation's transaction, so permission reads on `tx` serialize with the writes. `operation` is one of:

| `operation` | Client methods                                     |
| ----------- | -------------------------------------------------- |
| `stage`     | `stage`                                            |
| `preview`   | `preview`                                          |
| `commit`    | `runBatch`                                         |
| `read`      | `report`, `reconcile`, `reportPage`, `rows`, `row` |

It returns an `AuthorizationDecision`, the same shape Data Exports and Files use: `true` allows, and `false` or `{ allowed: false, reason }` denies. A denied `preview`, `runBatch` or read throws `RUN_NOT_FOUND`, so callers cannot tell a forbidden run from a missing one; a denied `stage` throws `FORBIDDEN`. Either error's `cause` is a `FORBIDDEN` `ImportsError` with `details: { operation, reason }` for your server logs; `toJSON()` omits it. Give `reason` as a short code matching `^[a-z][a-z0-9_]{0,63}$`; anything else is recorded as `null`, so free text with personal data never reaches the logs.

A denial writes nothing: a client of its own rolls its transaction back, and an `inTransaction` client leaves your transaction open and unchanged for you to commit or roll back. An error the hook throws is not a denial and propagates unchanged.

## Join a host transaction

```ts
import { createReadStream } from "node:fs";

// The run and the host's own row commit or roll back together.
await executor.transaction(async (tx) => {
  await tx.query(
    "insert into import_requests (tenant_id, run_id, requested_by) values ($1, $2, $3)",
    [tenantId, runId, actorId],
  );
  await imports
    .inTransaction(tx)
    .stage(runId, [
      { file: "accounts.csv", entity: "customers", bytes: createReadStream("accounts.csv") },
    ]);
});
```

`client.inTransaction(tx)` takes the executor from inside the host's `transaction` callback.
Passing the root executor throws `INVALID_INPUT`. Await each call before using that session
again, including through another client. Overlapping Imports operations throw
`TRANSACTION_BUSY`. Wrappers must forward the executor's `[sqlSession]` from
`@makerkit/stack-kit/sql` so clients recognize the same session. The Stack adapters set
it automatically.

Joined writes use savepoints. If you catch a staging error, you can correct the CSV and
retry the same run ID without losing unrelated work in the host transaction.
`runBatch` requires READ COMMITTED and throws `UNSUPPORTED_ISOLATION` otherwise.

## Errors and diagnostics

Expected refusals throw `ImportsError`. Test them with `isImportsError(error, code)`, which also recognizes errors from a second loaded copy of the package. Messages are not part of the contract; `details` never holds CSV contents.

```ts
import { createReadStream } from "node:fs";
import { isImportsError } from "@makerkit/imports";

try {
  await imports.stage(runId, [
    { file: "accounts.csv", entity: "customers", bytes: createReadStream("accounts.csv") },
  ]);
} catch (error) {
  if (isImportsError(error, "CSV_HEADER_INVALID")) {
    // `source` is the file's index in the list passed to `stage`.
    console.warn("Fix the header of file", error.details.source, error.details.reason);
  } else if (isImportsError(error, "RUN_EXISTS")) {
    console.warn("This run is already staged. Use a new run ID for a new export.");
  } else {
    throw error;
  }
}
```

| Code                      | When                                                                                                                                                                         |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`           | An argument is malformed: an ID, a page `limit` or batch `size` outside 1–1000, a cursor, a source list. `details: { path, reason }`                                         |
| `DEFINITION_INVALID`      | The definition has no revision or entities, an empty header, a link to an unknown entity or a cycle. `details: { path, reason }`                                             |
| `DEFINITION_CHANGED`      | The run was staged under another definition. Restore it, or stage and preview a new run.                                                                                     |
| `RUN_NOT_FOUND`           | The tenant has no run with this ID, or `authorize` denied an operation on it. A denial's `cause` is `FORBIDDEN` with `details: { operation, reason }`.                       |
| `FORBIDDEN`               | `authorize` denied `stage`. The `cause` is `FORBIDDEN` with `details: { operation, reason }`.                                                                                |
| `RUN_EXISTS`              | The tenant already staged this run ID. Run IDs are never reused.                                                                                                             |
| `TRANSACTION_BUSY`        | Another Imports operation is using the same session. Await it before trying again.                                                                                           |
| `UNIDENTIFIED_SESSION`    | A transaction executor is missing its session identity. Forward `[sqlSession]` when wrapping the executor.                                                                   |
| `PREVIEW_REQUIRED`        | `runBatch` before `preview`.                                                                                                                                                 |
| `CSV_MALFORMED`           | Invalid UTF-8, NUL, a stray or unclosed quote, or a record over 1,000,000 characters. `details: { source, record, reason }`, where `source` is the file's index in `sources` |
| `CSV_HEADER_INVALID`      | A file has no header, repeats a header or lacks a mapped one. `details: { source, reason, column? }`                                                                         |
| `HOST_CONTRACT_VIOLATION` | `inspect` returned an unknown or impossible action, a rejection without `reason`, or `write` returned no ID and revision. Inside a batch it fails the batch instead.         |
| `MIGRATION_RUN_NOT_FOUND` | A `@makerkit/imports/migration` helper found no ledger run.                                                                                                                  |
| `UNSUPPORTED_ISOLATION`   | `runBatch` ran in a transaction other than READ COMMITTED, where the per-tenant lock would not order writers.                                                                |

A schema name that is malformed or reserved throws the kit's `INVALID_SCHEMA`.

Problems with one row do not stop the import: the row is rejected with a `Diagnostic` whose `code` is a `DiagnosticCode`: `COLUMN_COUNT`, `MISSING_EXTERNAL_KEY`, `EXTERNAL_KEY_TOO_LONG`, `DUPLICATE_EXTERNAL_KEY`, `MISSING_LINK_KEY`, `UNRESOLVED_LINK`, `PARENT_REJECTED`, `PARENT_CHANGED`, `TARGET_CHANGED`, `ACTION_CHANGED` or `HOST_REJECTED`. A host rejection keeps the host's own stable code in `reason`.

## Preview and commit contract

| Change or event                        | What the operator sees                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Source file edited or replaced         | Staging freezes the mapped inputs. Staging the same run ID again throws `RUN_EXISTS`. Stage a new run to apply edited input.                                                                                                                                                                                                                                       |
| Mapping or definition revision changes | An active run throws `DEFINITION_CHANGED`. Restore the approved definition to resume, or stage a new run and preview again. Completed receipts stay readable.                                                                                                                                                                                                      |
| Target inserted, deleted or edited     | A change to the target ID or revision since preview rejects the row as `TARGET_CHANGED`. Other valid rows may commit.                                                                                                                                                                                                                                              |
| Parent disappears or changes           | The child is rejected as `PARENT_CHANGED`. If the parent's row in this run was rejected, the child is rejected as `PARENT_REJECTED`. A staged parent that successfully commits supplies its committed ID and revision.                                                                                                                                             |
| Write policy changes                   | The host authorizes each operation and rechecks domain eligibility inside the batch transaction. A domain refusal is recorded on the row as `HOST_REJECTED`. A changed action is rejected as `ACTION_CHANGED`.                                                                                                                                                     |
| Later batch fails                      | The batch rolls back along with its row outcomes. Earlier batches and receipts stay committed. The report shows `failed`, the unchanged checkpoint, the failing source address when available, and pending rows. Resuming or an automatic retry may attempt that checkpoint again. A lost connection can leave the previous state intact with no recorded attempt. |
| Completed checkpoint replayed          | A stale delivery returns `stale` with the current checkpoint, and a completed run returns `complete`, without reapplying rows. A new run over the same data makes a new preview against current state.                                                                                                                                                             |

The host's commit lookup must hold a suitable lock on each observed target and parent through the batch transaction, or provide an equivalent database guarantee. Locking the target alone does not protect a parent's revision. The revision must change whenever any state relevant to that record's approval changes. For absent targets, unique keys protect concurrent creation. The host must throw on a conflicting insert instead of overwriting the new target. Validate and authorize pending parents using their logical identity during preview and the concrete record during commit. Use transactional domain writes and an outbox for side effects.

## Driving batches from a queue

Keep the delivery loop in the host. A durable workflow can invoke one batch per step with a step name derived from the run ID and expected checkpoint. An outbox job can carry only the tenant and run IDs and the expected checkpoint. Retry the same delivery on failure. After a successful or stale delivery, use the returned checkpoint and an idempotent enqueue key for the next job. If scheduling fails, retry the current delivery so it recovers the handoff. Further delivery and handoff should stop when the result is `complete`. The examples run this checkpoint protocol in a local process. The engine has no retry policy of its own: a failed batch stays `failed` until the host delivers its checkpoint again.

```ts
/** One queue delivery. Returns the next job to enqueue, or null when the run is complete. */
async function deliverBatch(job: { runId: string; checkpoint: number }) {
  const result = await imports.runBatch({ ...job, size: 500 });
  switch (result.status) {
    case "running":
      return { runId: job.runId, checkpoint: result.checkpoint };
    case "stale":
      // Another delivery already moved the run. Continue from where it is.
      return { runId: job.runId, checkpoint: result.current };
    case "failed": {
      // The batch rolled back. Throw so the queue delivers this checkpoint again.
      const { source } = result.diagnostic;
      throw new Error(
        `Import batch failed at ${source ? `${source.file}:${source.row}` : "an unknown row"}`,
      );
    }
    case "complete":
      return null;
  }
}
```

## Testing your app

`createTestImports({ schema? })` from `@makerkit/imports/testing` applies the real migrations to an in-process PGlite database. Install `@electric-sql/pglite` as a dev dependency. PGlite is one session, so prove concurrency against real PostgreSQL.

```ts
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createImports, defineImport } from "@makerkit/imports";
import { createTestImports } from "@makerkit/imports/testing";

const database = await createTestImports();
try {
  const definition = defineImport({
    revision: "v1",
    entities: { customer: { externalKey: "ID", columns: { name: "Name" } } },
  });
  // Create your host's tables with `database.executor`, then pass your real host.
  const imports = createImports({ store: database.store, definition, host: testHost }).forTenant(
    "tenant-1",
    database.actor,
  );

  const csv = Buffer.from("ID,Name\nC1,Birch Plumbing\nC2,Rowan Electric\n");
  const staged = await imports.stage("run-1", [
    { file: "customers.csv", entity: "customer", bytes: Readable.from([csv]) },
  ]);
  assert.deepEqual(staged, { rows: 2 });

  await imports.preview("run-1");
  const result = await imports.runBatch({ runId: "run-1", checkpoint: 0, size: 100 });
  assert.equal(result.status, "complete");
  assert.deepEqual(await imports.reconcile("run-1"), { status: "reconciled" });
} finally {
  await database.close();
}
```

`createTestImports` returns `{ store, executor, actor, close }`. `actor` defaults to `{ actorId: "test-actor" }`; pass `actor` or `schema` to change them.

## Run the examples

Run these commands from this library's directory inside Stack. Use Node.js 24 and the pnpm version pinned in `package.json`. Start a disposable local PostgreSQL 17 server, install the workspace and build.

```sh
docker run --rm -d --name makerkit-imports-demo \
  -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1:55472:5432 postgres:17
export DATABASE_URL=postgres://postgres@127.0.0.1:55472/postgres
pnpm install --frozen-lockfile
pnpm build:library
```

### Dispatch

The files contain two customers, two sites, and four visits. The visit file can be supplied first. The mapping determines the execution order.

```sh
pnpm --silent demo dispatch setup
pnpm --silent demo dispatch stage move-1
pnpm --silent demo dispatch preview move-1
pnpm --silent demo dispatch run move-1 2
pnpm --silent demo dispatch report move-1
pnpm --silent demo dispatch run move-1 10
pnpm --silent demo dispatch report move-1
pnpm --silent demo dispatch row move-1 visit.csv 2
```

The first invocation of `run` stops after four rows, leaving four pending. A new process resumes at that checkpoint. A third invocation returns the same completed checkpoint and preserves the receipt.

### Support

The destination contains two customers. The export corrects one name and leaves the other unchanged. Two tickets can link to them. The third requester exists only in another tenant.

```sh
pnpm --silent demo support setup
pnpm --silent demo support stage move-2
pnpm --silent demo support preview move-2
pnpm --silent demo support run move-2 10
pnpm --silent demo support report move-2
```

The result accounts for all five records, with two created, one updated, one unchanged and one rejected with `UNRESOLVED_LINK`. The CLI prints JSON or one JSON object per line for reports. Reuse a run ID to read or resume its receipt. Use a new run ID for a new export or mapping. These examples use fixed synthetic tenants and should be run against a disposable database.

## Verification and current scope

```sh
pnpm ready
STACK_TEST_DATABASE_URL=$DATABASE_URL pnpm test:postgres
STACK_TEST_DATABASE_URL=$DATABASE_URL IMPORTS_TEST_VISITS=40000 pnpm test:postgres
docker stop makerkit-imports-demo
```

`test:postgres` installs the tables in a uniquely named schema and drops it afterwards; its preview-upgrade test sets the upgrade SQL's schema variables to names unique to the run and drops those schemas too. It skips with a hint when `STACK_TEST_DATABASE_URL` is unset and fails when `CI` is set. The PostgreSQL tests cover interrupt and resume, unchanged replay, duplicate keys across files, cross-tenant links, two connections racing the same checkpoint, two approved runs competing for one external key, rollback after an earlier batch committed, definition and target drift, parent drift, a refused REPEATABLE READ batch, the preview upgrade, and a streamed 1,005-row import by default. Set `IMPORTS_TEST_VISITS=40000` to run the Dispatch Desk scale check. The [PostgreSQL integration tests](examples/postgres.test.ts) exercise these cases through the public engine.

The first slice supports UTF-8 comma-separated files and acyclic links. CSV structure errors and missing headers abort staging. Width errors on individual records appear in the preview. Staging and preview use bounded memory, but each is one transaction and preview does indexed lookups and writes per row. Large production imports need workload-specific performance validation. Configure host retention for staged data and receipts. The SDK drops mapped inputs as their rows reach a terminal result. The host owns review workflows, production delivery configuration and cleanup.

Always use a fresh run ID for a new import, including after receipt retention expires. Tenant IDs, run IDs, entity names and source file labels follow the shared ID rule: 1–255 UTF-16 code units, well-formed, with no control characters.

## Existing-ledger migrations

`@makerkit/imports/migration` holds helpers for a host-owned ledger that moves a large dataset through many import runs. The ledger's batch and count shapes are exported as `MigrationBatch` and `MigrationCounts`. Times are accepted as `Date` or ISO strings, and the ledger receives ISO 8601 strings.

| Helper                       | Use                                                                  | Result                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `openMigrationDraft`         | Create a draft, or reopen one by ID                                  | `{ status: "created" \| "opened", id }` or `{ status: "not_draft" }`                                                                    |
| `resumeBatchMigration`       | Start a draft, or restart a stopped, failed or stalled run           | `{ status: "started", step, from, rows }`, or `{ status }` with `running`, `done`, `empty` or `changed`                                 |
| `stopBatchMigration`         | Stop a running run                                                   | `{ status: "stopped" \| "not_running" }`                                                                                                |
| `advanceBatchMigration`      | One worker step for the expected step number                         | `{ status }` with `idle`, `handover` (and `staged`), `work` (and `importRunId`, `migration`) or `ended` (and `run`, `outcome`, `error`) |
| `advanceMigrationCheckpoint` | Move the run's step from `expected` to the next in one storage write | `{ status: "advanced", step }` or `{ status: "stale" }`                                                                                 |
| `isMigrationStalled`         | Whether a running run was last touched more than `stallMs` ago       | `boolean`                                                                                                                               |
| `reconcileMigration`         | Sum receipt groups per declared step and check each applied group    | `{ steps, totals, reconciles }`                                                                                                         |
| `reconciles`                 | Whether one set of counts adds up to its `source`                    | `boolean`                                                                                                                               |

`openMigrationDraft`, `resumeBatchMigration` and `stopBatchMigration` throw `MIGRATION_RUN_NOT_FOUND` when the ledger has no run. `advanceBatchMigration` returns `idle` instead.

<!-- snippet:preamble -->

```ts
import type {
  MigrationBatch,
  MigrationLedger,
  MigrationPreparation,
  MigrationRunState,
} from "@makerkit/imports/migration";

type LedgerError = "DEFINITION_UNAVAILABLE" | "ATTEMPT_MISSING" | "CHUNK_REFUSED";
/** The host's ledger, bound to the transaction that holds the run's row lock. */
declare const ledger: MigrationLedger<MigrationRunState, LedgerError, string>;
declare const crmMigration: { revision: string };
/** Stages one pending ledger batch as an import run. */
declare function stageChunk(
  batch: MigrationBatch,
): Promise<MigrationPreparation<LedgerError, string, { importRunId: string }>>;
```

```ts
import { advanceBatchMigration, resumeBatchMigration } from "@makerkit/imports/migration";

const resumed = await resumeBatchMigration({
  ledger,
  actingBy: actorId,
  now: new Date(),
  // The chunk count and revision the operator previewed. Null when restarting a started run.
  previewed: { total: 12, revision: "crm-export-7" },
  stallMs: 15 * 60 * 1000,
});
if (resumed.status === "changed") console.warn("The draft changed. Preview it again.");

if (resumed.status === "started") {
  const advance = await advanceBatchMigration({
    ledger,
    expected: resumed.step,
    now: new Date(),
    // Error codes recorded when `definition` returns null or a staged batch has no attempt.
    unavailable: "DEFINITION_UNAVAILABLE",
    missingAttempt: "ATTEMPT_MISSING",
    definition: () => crmMigration,
    prepare: ({ batch }) => stageChunk(batch),
  });
  switch (advance.status) {
    case "handover": // A batch was prepared. Hand `advance.staged` to the import that applies it.
    case "work": // An import attempt is queued. Run `advance.importRunId`, then advance again.
    case "ended": // The run finished in this call as `advance.outcome`: "done" or "failed".
    case "idle": // The step moved on, or the run is stopped or finished.
  }
}
```

For `resumeBatchMigration`, the host records the draft's chunk count and revision when the operator previews it. Pass that pair as `previewed: { total, revision }`. The ledger's `measure()` must return the current revision under the same run lock as draft edits and approval. Use a content digest or a durable generation that changes whenever the source, mapping, or order changes. A count-only preview must be refreshed before starting a draft. Resuming an already-started run accepts `previewed: null`.

For an empty preparation or completed attempt, `failed` includes all `unresolved` rows. Applied receipts store the two categories separately. Counts must be nonnegative safe integers; anything else throws `INVALID_INPUT` before the batch is marked applied. Receipt step names must be unique, and every group must belong to a declared step. Reconciliation checks each applied group, so discrepancies in separate groups remain visible.
