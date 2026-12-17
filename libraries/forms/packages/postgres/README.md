# @makerkit/forms-postgres

The PostgreSQL store for `@makerkit/forms`: migrations, tenant-scoped queries, savepoints, and advisory locks. It runs over any `SqlExecutor` from `@makerkit/stack-kit/sql`, such as `fromPg(pool)` for node-postgres. Use [`@makerkit/forms-drizzle`](../drizzle/README.md) to join Drizzle transactions instead.

`migrateForms({ executor, tenantIdType })` applies the migrations for a `uuid`, `text`, or `bigint` tenant column with the kit's `migrate`, which creates the schema, runs pending migrations once under a lock, and records their checksums. It first checks that an existing installation uses the same tenant type and throws `FormsError` `SCHEMA_MISMATCH` (`details.reason: "tenant_id_type"`) otherwise: each type has its own migration SQL, so the kit alone would report a misleading checksum mismatch. `formsMigrations(tenantIdType)` returns the raw migration set for `renderSql` or `plan`. The schema defaults to `forms`; pass the same `schema` to `migrateForms` and the store to choose another.

```ts
import { migrateForms, postgresFormsStore } from "@makerkit/forms-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await migrateForms({ executor, tenantIdType: "uuid" });

const store = postgresFormsStore(executor, { tenantIdType: "uuid" });
await store.checkSchema();
```

The kit's ledger records applied versions and checksums, which `checkSchema()` reads, so run it as a step of your existing migration tool rather than copying the SQL.

Tenant IDs cross the API as strings. Keep the same tenant column type for the lifetime of the installation. Add external foreign keys and workload-specific indexes in customer migrations. `checkSchema()` throws `FormsError` with code `SCHEMA_MISMATCH` when the installation is missing (including a database where `migrate` never ran), has another tenant type, or predates the release baseline. It throws the kit's `SCHEMA_OUTDATED` error when migrations are pending, and `MIGRATION_CHECKSUM_MISMATCH` or `MIGRATION_HISTORY_INVALID` when the ledger does not match this release's migrations.

Inside `forms.inTransaction(tx)`, `tx` is a `SqlExecutor` bound to one transaction, such as the one `executor.transaction(async (tx) => ...)` passes. Passing the root executor instead throws `FormsError` `INVALID_REQUEST` with `details: { path: "tx", reason: "not_a_transaction" }`, because its statements would each commit on their own. The workspace guide has a [complete example](../../README.md#join-a-host-transaction).

Finalization under the single-response or collector-capacity policy requires `READ COMMITTED`, the PostgreSQL default. Forms needs PostgreSQL 16 or later.

With postgres.js, pass `fromPostgresJs(client)` from `@makerkit/stack-kit/sql/postgres-js`. If you wrap a transaction executor in your own `SqlExecutor`, forward its `[sqlSession]` key (exported from `@makerkit/stack-kit/sql`) and its `savepoint` method, so Forms recognizes the transaction and uses the driver's savepoints.

For an untracked preview installation, back up the database and stop all preview instances. Call `migrateForms` with `baseline: 1` and the original `tenantIdType`. It removes the obsolete `schema_version` column if present, installs the missing v1 objects, checks the resulting schema and records the baseline in one transaction. Never run preview and release instances together because their advisory locks use different keys.

A local PostgreSQL 18 benchmark used 300,025 synthetic submissions for one form. The queried revision had 25 older drafts and 150,000 newer finalized responses, while the other revision held 150,000 drafts. Listing the selected revision's 25 drafts returned the same rows before and after the migration. Over five warm runs, median server execution time dropped from 14.267 ms to 0.075 ms. The query touched 5 shared buffers after migration, down from 8,061. The additional index occupied about 27 MiB in that dataset. These figures exclude application and network time.

## Run a local write-contention check

Run the SDK with 16 PostgreSQL connections and a disposable empty database. The suite installs and removes its own Forms schema.

```sh
pnpm exec vp run -r build
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms \
  pnpm --filter @makerkit/forms-drizzle test:load --disableConsoleIntercept
```

In a local PostgreSQL 18 run, 512 concurrent and retried calls from 128 respondents produced exactly 128 submissions and 128 receipts. The run recorded 2,716 calls per second at 9.4 ms p95. A separate burst of 256 requests competing for 32 remaining slots on a form with 25,000 historical collectors accepted exactly 32 collectors. It recorded 299 calls per second at 75.5 ms p95. These are local SDK measurements that count replays and refusals. Use the test to check correctness across runtime environments. It reports timings without enforcing a latency threshold.

## Database errors

PostgreSQL failures from SDK statements and adapter-owned transaction commands surface as `PostgresStorageError`, a `StackError` with code `STORAGE_FAILURE`. Its `details` hold the `operation` and, when the driver reported one, the `sqlState`; `retryable` is true for serialization failures and deadlocks. Test it with `isPostgresStorageError(error)`, which recognizes it across loaded package copies. `sqlState` is set only for PostgreSQL server errors, not for Node system error codes such as `EPIPE`. Its message and `toJSON()` omit SQL, bind parameters, server details, and the raw driver exception, which stays available as `cause` for server logs. Forms domain errors and errors thrown by application callbacks continue to propagate through the transaction.

## Version 1 installation

Fresh installations apply one migration, `0001_init`. It includes form archiving, purge state, collection windows, successor draft links and completion tracking. Preview upgrades preserve drafts and leave unknown historical completion times null. Plan for write locks during index creation on an existing database.

Earlier previews with split migrations or a version 1 schema that predates the field library have different checksums. For disposable development databases with that history, use a fresh schema. Preserve any data you need before switching. Never rewrite ledger entries to bypass a checksum mismatch.
