# @makerkit/booking-postgres

PostgreSQL storage for [`@makerkit/booking`](../../README.md). Install it when your
bookings live in PostgreSQL 14 or later and you connect through node-postgres,
postgres.js or PGlite. Drizzle applications add
[`@makerkit/booking-drizzle`](../drizzle/README.md) on top of it.

The package provides:

- `postgresAdapter(executor, options?)`, the adapter you pass to `createBooking`.
- `migrations` and the `makerkit-booking` CLI, which install the SQL schema.
- `createTestBooking()` from `@makerkit/booking-postgres/testing`, a booking service
  on an in-process PGlite database for [tests](#testing).

The [Booking guide](../../README.md) covers the client API, booking rules and errors.
This README covers the database side: migrations, drivers, transactions, the
adapter-level contract and privileges.

The adapter runs on any `@makerkit/stack-kit` SQL executor, implements
contract version 1, identifies itself as `postgres`, and requires schema version **3**.
Construction is synchronous and performs no I/O. Run migrations during deployment,
then check compatibility at application startup.

## Install and migrate

```sh
pnpm add @makerkit/booking @makerkit/booking-postgres @makerkit/stack-kit pg
pnpm exec makerkit-booking migrate --connection-string "$DATABASE_URL"
```

`pg` is required only for the CLI's `migrate` command and for the `fromPg`
executor; postgres.js and PGlite applications use their own driver.

When you [link Stack as TypeScript source](../../../../README.md#using-typescript-source-in-a-workspace),
install `@types/node` in the host and include `"node"` in its TypeScript `types`
for the adapter’s use of `Buffer`. Run the linked CLI with the same condition
so that Node can load its workspace dependencies without a build.

```sh
NODE_OPTIONS=--conditions=source pnpm exec makerkit-booking sql
```

The npm package installs the compiled CLI. Its three commands run on Node.js.

| Command                                       | What it does                                                            | Options                                                                   |
| --------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `makerkit-booking migrate`                    | Applies the pending migrations in one transaction.                      | `--connection-string <url>` (otherwise `DATABASE_URL`), `--schema <name>` |
| `makerkit-booking sql`                        | Prints the complete migration script to stdout. Needs no database.      | `--schema <name>`                                                         |
| `makerkit-booking export --drizzle-kit <dir>` | Writes the script as a drizzle-kit custom migration. Needs no database. | `--schema <name>`                                                         |

```sh
makerkit-booking migrate --schema Custom_Booking
makerkit-booking sql --schema Custom_Booking > booking.sql
makerkit-booking export --drizzle-kit ./drizzle --schema Custom_Booking
```

Each option takes one value and may appear once. Diagnostics and generated paths
go to stderr. On success `migrate` reports the schema version and how many
migrations it applied. A failure prints one line, `<message> [<reason>]`, followed
by `(core/N)` when it concerns one migration, and exits with status 1.

Give Booking a schema of its own. Version 1 creates the `schema_migrations` ledger
itself, so installing into a schema that another Stack library has already migrated
fails with `MIGRATION_FAILED` (cause `42P07`).

### Schema names

Schema names default to `booking`, are case-preserved and quoted, and must match
`^[A-Za-z_][A-Za-z0-9_]{0,62}$`. `public`, `information_schema`, and names starting
with `pg_` are rejected: by the adapter with `VALIDATION_FAILED` reason
`invalid_schema`, by the migrator with `INVALID_SCHEMA`. Pass `{ schema: "Custom_Booking" }`
as the second factory argument, or as `schema` to the migration functions. The CLI,
the adapter and `createBookingSchema` in `@makerkit/booking-drizzle/schema` must all
use the same name.

### Check the schema at startup

Create the adapter over your pool, verify the schema, then create the service.
`checkSchema()` only reads. It never installs or repairs anything.

```typescript
import { createBooking, isBookingError } from "@makerkit/booking";
import { postgresAdapter } from "@makerkit/booking-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = postgresAdapter(fromPg(pool));

try {
  const { version } = await adapter.checkSchema();
  console.info("Booking schema version", version);
} catch (error) {
  if (isBookingError(error, "SCHEMA_OUTDATED")) {
    // details.reason says what is missing, for example "migrations_pending".
    console.error("Run makerkit-booking migrate before starting:", error.details?.reason);
  }

  throw error;
}

export const booking = createBooking({ adapter });
export const clinic = booking.forTenant("clinic");
```

You own the pool and close it with `pool.end()` at shutdown. The client that
`forTenant` returns is described in the [Booking guide](../../README.md).

### Migrate from code

The root entry exports `migrations`, Booking's migration set for the shared Stack
migrator in `@makerkit/stack-kit/sql`. Its namespace is `core`, its default schema
is `booking`, and its placeholder is `__BOOKING_SCHEMA__`. The CLI is a thin wrapper
around the same functions. The TypeScript examples from here to
[Reads, results, and errors](#reads-results-and-errors) build on each other: a later
one uses the imports of the earlier ones.

<!-- snippet:preamble -->

```ts
import { migrations, postgresAdapter } from "@makerkit/booking-postgres";
import { migrate, plan, renderSql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import type { Pool } from "pg";

async function install(pool: Pool) {
  const executor = fromPg(pool);

  const before = await plan({ executor, migrations });
  const applied = await migrate({ executor, migrations });
  const compatible = await postgresAdapter(executor).checkSchema();
  const script = await renderSql({ migrations });

  return { before, applied, compatible, script };
}
```

Pass `schema` to `plan`, `migrate` or `renderSql` for a custom schema.

| Call                                | Database access                                                                                              | Returns                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `plan({ executor, migrations })`    | Reads history without writes or locks.                                                                       | `{ schema, namespace, version, applied, pending }`. The result is advisory.                                    |
| `migrate({ executor, migrations })` | Needs a transactional executor. Rechecks under its lock in one READ COMMITTED transaction.                   | `{ schema, namespace, version, applied, baselined }`. `applied` lists only the migrations this call installed. |
| `renderSql({ migrations })`         | None.                                                                                                        | The complete script as a string.                                                                               |
| `adapter.checkSchema()`             | Reads only. Validates the ledger with the same rules, then the constraints and triggers that writes rely on. | `{ version }`.                                                                                                 |

Fresh installs apply `0001_init.sql`, `0002_resource_blocks.sql` and `0003_reschedule_block.sql` in one transaction.
An existing release installation applies only pending migrations. Version 3 replaces the command function in place, preserving grants and adding atomic block rescheduling. The `core` ledger in
`<schema>.schema_migrations` records one SHA-256 checksum per migration before schema substitution.
Grant the server access to `resource_blocks` together with the migration. The upgraded
command checks closures for legacy writers too. Keep the grants and schema on rollback
and remember that older readers cannot preview closures.
Rerunning the installer is a no-op. Startup checks accept newer well-formed history
during a rolling deploy. A schema installed by a pre-release build records a different
checksum and is refused with `MIGRATION_CHECKSUM_MISMATCH`: install into a fresh schema.

### Use your own migration runner

Consumers may run booking SQL through their own migration flow. Use `makerkit-booking sql`
for a complete script or `export --drizzle-kit <dir>` for a custom migration; the built-in
`migrate` command is optional. The library owns the SQL definitions, constraints, checksums,
and upgrade compatibility. The application owns execution order, deployment timing, backups,
and its migration runner. Keep the booking schema excluded from ORM-generated schema diffs.

Run the whole script in one READ COMMITTED transaction on one session. It contains
no `BEGIN` or `COMMIT`, and outside a transaction it stops with
`UNSUPPORTED_ISOLATION` before any DDL. With `psql`:

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f booking.sql
```

### Diagnose a failed startup or migration

`adapter.checkSchema()` throws a `BookingError`. For `SCHEMA_OUTDATED`, `details`
also carries `requiredVersion` and `actualVersion`.

| Code              | `details.reason`                                           | Meaning                                                                                                                     |
| ----------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `SCHEMA_OUTDATED` | `schema_missing`, `ledger_missing`, `migrations_pending`   | The database needs migrations. Run `makerkit-booking migrate`, then rerun `checkSchema()`.                                  |
| `SCHEMA_OUTDATED` | `allocation_exclusion_missing`, `block_exclusion_missing`  | The schema drifted despite its migration history. See the recovery steps below.                                             |
| `SCHEMA_OUTDATED` | `event_position_trigger_missing`                           | The event position triggers are missing or altered. Restore them from the migration definition, then rerun `checkSchema()`. |
| `ADAPTER_ERROR`   | `migration_checksum_mismatch`, `migration_history_invalid` | The ledger disagrees with this package. `details.value` names the migration as `core/N`.                                    |
| `ADAPTER_ERROR`   | `schema_check_failed`                                      | The check could not read the ledger or the catalogs.                                                                        |

`migrate`, `plan` and the CLI report these codes from `@makerkit/stack-kit`:

| Code                          | CLI output                                                | Meaning                                                                                         |
| ----------------------------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `SCHEMA_UNMANAGED`            | `[objects_without_ledger]` or `[foreign_ledger]`          | The schema holds objects without a ledger, or a `schema_migrations` relation from another tool. |
| `MIGRATION_CHECKSUM_MISMATCH` | `[checksum_mismatch] (core/N)`                            | An applied migration differs from this package's.                                               |
| `MIGRATION_HISTORY_INVALID`   | `[version_gap]`, `[unknown_version]` or `[name_mismatch]` | The ledger has a gap, a version this package does not know, or a different migration name.      |
| `MIGRATION_FAILED`            | The message alone, or `[btree_gist_unavailable]`          | A migration statement failed and the run rolled back. The driver error is the `cause`.          |
| `UNSUPPORTED_ISOLATION`       | `[isolation_level]` or `[no_transaction]`                 | The migration did not run in a READ COMMITTED transaction.                                      |

What to do:

- **`allocation_exclusion_missing` or `block_exclusion_missing`.** Keep booking writes disabled. Compare
  against a known-good schema, reconcile any conflicting allocations, and have a
  database administrator restore the exclusion constraint. Obtain the
  `allocations_no_overlap` or `resource_blocks_no_overlap` definition from `makerkit-booking sql --schema <name>`
  using the deployed version. Have the administrator compare the restored keys,
  operator classes, and predicate with the known-good definition, then rerun
  `checkSchema()` before re-enabling writes. A current ledger makes `migrate` a no-op.
- **`SCHEMA_UNMANAGED`.** Verify the configured schema name and recover the
  authentic ledger from a known-good backup. The installer refuses to adopt an
  unmanaged populated schema.
- **Checksum or history errors.** Compare the deployed package and migration
  ledger with the known-good version. Preserve the original migration files and
  ledger while investigating.
- **`btree_gist_unavailable`.** A database administrator must provision the
  extension.

The CLI adds its own reasons:

| CLI reason                                                                                              | Meaning                                                                            |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `invalid_cli_arguments`                                                                                 | Unknown command or option, a repeated option, or a missing value.                  |
| `invalid_schema`                                                                                        | `--schema` is not a valid schema name.                                             |
| `connection_string_missing`                                                                             | `migrate` got neither `--connection-string` nor `DATABASE_URL`.                    |
| `pg_unavailable`                                                                                        | `migrate` could not load `pg`. Install it.                                         |
| `connection_failed`                                                                                     | Check the database URL, credentials and network connectivity.                      |
| `migration_failed`                                                                                      | The migration failed with an unexpected driver error.                              |
| `connection_close_failed`                                                                               | The migrations completed, but closing the session failed.                          |
| `export_locked`, `export_conflict`, `export_journal_unsupported`, `export_path_unsafe`, `export_failed` | See [Application-owned Drizzle migrations](#application-owned-drizzle-migrations). |

### Search-path guard

The migrator restricts the search path to the destination schema, `pg_catalog`
and `pg_temp` while installing each migration. Use a dedicated schema owned by
the migration role. Created functions pin their own search path to `pg_catalog, pg_temp`.
Booking schema names and extension namespaces are resolved explicitly. Programmatic
`migrate` owns its transaction, so the local setting ends with that transaction.
The `renderSql` / drizzle-kit export saves and restores the caller's search
path inside the application-owned transaction. Run the whole generated script on
one session at READ COMMITTED; do not split or remove its guard statements.

## Adapter and executors

The root entry exports `postgresAdapter`, `migrations` and the
`PostgresAdapterOptions` type. Executors and their types come from
`@makerkit/stack-kit/sql`. The overloads are:

```text
postgresAdapter(
  executor: TransactionalSqlExecutor,
  options?: PostgresAdapterOptions,
): BookingAdapter<SqlExecutor>;
postgresAdapter(
  executor: SqlExecutor,
  options?: PostgresAdapterOptions,
): BookingAdapter<never>;
```

| Option   | Default            | Purpose                                                                      |
| -------- | ------------------ | ---------------------------------------------------------------------------- |
| `schema` | `"booking"`        | The schema that holds the booking tables. See [Schema names](#schema-names). |
| `clock`  | the database clock | A `Clock` (`{ now(): Date }`) that decides time in commands and reads.       |

A transactional executor supports transaction joining. A query-only executor has `joinTransaction: false`
and no `transaction(fn)` method. If a transactional executor is typed only as
`SqlExecutor`, its return type conservatively remains `BookingAdapter<never>`;
runtime capability follows the actual callable `transaction` method.

Both kinds declare the `roundRobin`, `bookingTransfers`, `capacity`, `bookingLimits`
and `bookingLimitTimeZones` capabilities. A transactional executor adds
`historicalRoundRobin`, `recurringBookings`, `holds` and `approvals`. A query-only executor has `holds` and
`approvals` only without a clock, and never `recurringBookings`.

For a [finished round-robin visit](../booking/README.md#record-a-visit-after-it-ends), supply the
host’s `resourceId` and a transactional executor such as `fromPg(pool)`. The adapter locks
the booking type and restores the previous host in the same transaction as the reservation.
This preserves the next turn under concurrent writes. With either clock, a query-only executor
lacks `historicalRoundRobin`, so the service refuses this check or create with
`VALIDATION_FAILED` and `unsupported_assignment_strategy`.

### The adapter clock

In production, omit `clock`: PostgreSQL time decides. Pass one in tests, and give
`createBooking` the same clock, as `createTestBooking({ clock })` does.

With a clock, each command and time-based read carries its time, so hold deadlines,
idempotency expiry and approval deadlines follow the service's clock. What is
rechecked after a lock wait depends on the executor:

- A transactional executor rechecks minimum notice, original starts and the hold
  or approval deadline after lock waits. A late decision rolls back its writes,
  event and claim.
- A query-only executor checks ordinary writes at dispatch only. It cannot recheck
  a hold, confirmation or approval deadline, so a clocked query-only adapter omits
  the hold and approval capabilities. Service calls that require them fail with
  `VALIDATION_FAILED` reason `unsupported_holds` or `unsupported_approvals`. Use
  `fromPg(pool)` or another transactional executor, or omit the adapter clock.
- By default, manual creates and reschedules must finish admission before the visit ends.
  With an injected adapter clock and a query-only executor, these writes fail
  with `VALIDATION_FAILED` reason `transaction_unsupported`. Use a transactional
  executor for a post-lock clock check or omit the adapter clock to use database time.
  With [`allowEnded: true`](../booking/README.md#record-a-visit-after-it-ends) there is no
  end cutoff to recheck. Approval deadlines still need transaction support.

Block creation checks live holds under the resource lock. PostgreSQL uses the database
clock after acquiring the lock, or the injected time sampled at command dispatch.
If a hold expires during a wait with an injected clock, retry the refused closure.
Block results always use UTC milliseconds regardless of the session time zone.

A clock without `now()`, or whose `now()` returns no valid `Date`, fails with
`VALIDATION_FAILED` reason `invalid_clock`.

### Drivers

| Driver        | Executor                                                         |
| ------------- | ---------------------------------------------------------------- |
| node-postgres | `fromPg(pool)` from `@makerkit/stack-kit/sql/pg`                 |
| postgres.js   | `fromPostgresJs(sql)` from `@makerkit/stack-kit/sql/postgres-js` |
| PGlite        | `fromPGlite(db)` from `@makerkit/stack-kit/sql/pglite`           |

`fromPg(pool)` borrows and releases one client per transaction; the caller owns
the pool's lifecycle and calls `pool.end()` at shutdown. PGlite must load
`btree_gist` and validates nonconcurrent constraints and rollback only; it does
not replace real PostgreSQL integration or concurrency testing. Use
`prepare: false` with postgres.js behind transaction poolers. Local Workers smoke
results do not establish hosted Hyperdrive compatibility.

postgres.js and PGlite executors are built the same way. Pass either one to
`postgresAdapter` and to `migrate`:

```typescript
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import postgres from "postgres";

// postgres.js: disable prepared statements behind a transaction pooler such as PgBouncer.
const sql = postgres(process.env.DATABASE_URL ?? "", { prepare: false });
const overPostgresJs = fromPostgresJs(sql);

// PGlite: load the btree_gist extension, which the schema requires.
const database = new PGlite({ extensions: { btree_gist } });
const overPGlite = fromPGlite(database);
```

The next example shows the three adapter shapes: over a pool with an explicit
schema, over any transactional executor, and over a query-only executor.

<!-- snippet:preamble -->

```ts
import { BookingError } from "@makerkit/booking";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

function createAdapters(
  pool: Pool,
  transactional: TransactionalSqlExecutor,
  queryOnly: SqlExecutor,
) {
  const pooled = postgresAdapter(fromPg(pool), { schema: "booking" });
  const interactive = postgresAdapter(transactional);
  const atomic = postgresAdapter(queryOnly);

  return { pooled, interactive, atomic };
}
```

### Write your own executor

To support another driver, implement `SqlExecutor` from `@makerkit/stack-kit/sql`.
Bind parameters; never interpolate caller values. An executor's `transaction`
must lend one exclusive session, run all callback queries on that session, resolve
only after commit, and reject after rollback. A caught query failure outside a
savepoint must still prevent commit. A query-only root must execute each command
statement atomically. Do not pass an already-active transaction as the root
executor: pass it using `{ transaction }` to reads and commands.

Some drivers fail a whole transaction after any failed query, even a caught one,
unless it ran inside the driver's own savepoint (postgres.js `savepoint()`). Such an
executor supplies `savepoint(fn)` on its transaction sessions; the adapter then
uses it around joined commands instead of issuing `SAVEPOINT` statements itself.

## Transaction ownership

### Book inside your own transaction

To commit a booking together with your own rows, open a transaction on the
executor and pass its session as `{ transaction }` to each booking call. If
anything in the callback throws, the booking rolls back with your rows.

```typescript
import type { BookingService } from "@makerkit/booking";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

interface Order {
  tenantId: string;
  orderId: string;
  bookingTypeId: string;
  startsAt: string;
}

async function bookWithOrder(
  booking: BookingService<SqlExecutor>,
  executor: TransactionalSqlExecutor,
  order: Order,
) {
  return executor.transaction(async (tx) => {
    const appointment = await booking.forTenant(order.tenantId).bookings.create(
      {
        bookingTypeId: order.bookingTypeId,
        startsAt: order.startsAt,
        idempotencyKey: order.orderId,
      },
      { transaction: tx },
    );

    await tx.query("UPDATE shop.orders SET booking_id = $1 WHERE tenant_id = $2 AND id = $3", [
      appointment.id,
      order.tenantId,
      order.orderId,
    ]);

    return appointment;
  });
}
```

`booking` is the service from [Check the schema at startup](#check-the-schema-at-startup)
and `executor` is the `fromPg(pool)` its adapter was built on. Expected refusals
such as `SLOT_UNAVAILABLE` throw a `BookingError`, which rolls the transaction back
unless you catch it inside the callback. You own retrying the whole transaction.

When the transaction holds only booking calls, use `client.transaction(fn)` from the
[Booking guide](../../README.md) instead: its callback client is already bound to
the transaction, and after hooks run when it commits.

### The adapter-level contract

The rest of this section describes `adapter.execute` and `adapter.read`, which the
service calls for you. Read it when you call the adapter directly or need the exact
locking and retry rules.

Every read and command accepts an optional `{ transaction: tx }` for an already
active, exclusively borrowed session. The application owns begin/commit/rollback
and retrying its entire transaction. The adapter uses a savepoint around joined
commands; a conflict or unexpected command failure rolls back command writes
while preserving earlier caller writes. Locks acquired by successful commands
remain held until the caller ends the transaction.

<!-- snippet:preamble -->

```ts
import type { BookingCommand } from "@makerkit/booking/adapter";

async function joinCallerTransaction(executor: TransactionalSqlExecutor, command: BookingCommand) {
  const adapter = postgresAdapter(executor);

  return executor.transaction(async (transaction) => {
    const result = await adapter.execute(command, { transaction });
    const resources = await adapter.read.resources.list(
      { tenantId: command.tenantId, limit: 25 },
      { transaction },
    );

    return { result, resources };
  });
}
```

For library-owned composition, use the optional `adapter.transaction(fn)` method.
Pass its callback session to **every** participating read and command. The method
is optional in the shared adapter contract, even when this factory supplies it.
Joined reads and commands serialize by the executor’s `[sqlSession]` identity (or by handle when absent),
including calls started with `Promise.all`. Copy `[sqlSession]` when wrapping an executor. Await every call inside the callback;
the handle becomes inactive when the callback settles, and later use fails with
`VALIDATION_FAILED` reason `invalid_transaction`. Application errors thrown by the
callback propagate unchanged after rollback; only database session errors are
sanitized. Catching a failed session query outside a command savepoint does not
make the transaction committable.

Inside `transaction(fn)`, every call must pass `{ transaction }` to join the
callback session. A non-joined write on the same resource can wait forever for
locks held by the outer callback, which is itself awaiting that write. Starting a
root transaction inside the callback also borrows another connection; any
root read with pool `max: 1` waits forever for the callback's connection.
With `max: 1`, a nested root transaction waits for that connection too.
Pass the handle explicitly to reads and writes, and avoid nested root transactions.
Configure node-postgres `connectionTimeoutMillis` to bound connection acquisition
and PostgreSQL `lock_timeout` on connections to bound lock waits.

```ts
async function compose(pool: Pool, command: BookingCommand) {
  const adapter = postgresAdapter(fromPg(pool));

  if (adapter.transaction === undefined) {
    throw new BookingError("VALIDATION_FAILED", "Transaction support is required.", {
      details: { reason: "transaction_unsupported", value: "transaction" },
    });
  }

  return adapter.transaction(async (transaction) => {
    const result = await adapter.execute(command, { transaction });
    const resources = await adapter.read.resources.list(
      { tenantId: command.tenantId, limit: 25 },
      { transaction },
    );

    return { result, resources };
  });
}
```

An expected `{ ok: false }` result does not throw or roll back earlier caller
writes. Inspect it and throw your application error if the whole composition
must abort. Without `{ transaction }`, commands use their own transaction when
available, or one atomic statement on a query-only executor.

Only owned transactions retry definite deadlock (`40P01`) or serialization
(`40001`) aborts: three total attempts with bounded jitter (10–20 ms, then
20–40 ms). **`transaction(fn)` may run the entire callback three times.** Keep
external side effects retry-safe; for example, write an application-owned outbox
on the same callback session and deliver after commit. Joined commands and
query-only statements are never automatically retried. Connection loss with an
unknown commit outcome and cleanup failures are never automatically retried.

A booking type write locks the type's row, then the resource rows of its
assignments in `"C"` collation order. Editing a booking type that relies on its resources'
default schedules (an active assignment without its own `scheduleId`) writes
those resource rows, so it briefly serializes with bookings on those resources:
at `READ COMMITTED` they wait for the edit, at `REPEATABLE READ` and above an
overlapping one fails with `40001`, and a caller-owned transaction that books
several booking types can deadlock (`40P01`) with an edit of one of them. Owned
transactions retry these; joined commands throw retryable
`CONCURRENCY_RETRY_EXHAUSTED`. Within one transaction, book booking types in a
deterministic order (for example, by ID) to avoid the deadlock.

Limited booking types serialize admissions on their type row, including bookings
in different calendar periods.

Concurrent joined calls are serialized per handle and leave identical final state and invariants on every adapter. Which call loses and its error code depend on timing; await all calls before the transaction callback settles.

## Reads, results, and errors

This section is the contract of `adapter.read` and `adapter.execute`, the layer
below the client. Application code normally calls the client, which applies its
own defaults, such as a page `limit` of 50 and at most 100.

### Reads

All domain reads require `tenantId`, including child loads and joins. Catalog and
migration-ledger checks are schema-scoped. Authorization belongs in server code;
a cursor or a tenant field does not authorize a request.

List calls require an integer `limit` from 1 through 1,000 and return
`{ items, nextCursor }`. Pass a non-null `nextCursor` as `cursor` with the same
tenant, collection, and filters. Resources, schedules and booking types order by
ID with `"C"` collation; bookings order by `(starts_at, id)`. Cursors are opaque,
versioned, unpadded base64url JSON, bounded to 16 KiB. Invalid or mismatched
cursors raise `VALIDATION_FAILED` with `details.reason: "invalid_cursor"`;
invalid limits use `"invalid_limit"`. Empty and final pages have `nextCursor: null`.
Pages do not form a snapshot across requests.

Child arrays have deterministic
storage ordering and need not preserve input order. Events order by
per-booking `sequence`, equal to the booking version after each write. Event
`at` and mutation `updatedAt` are clamped to at least the stored `updatedAt`
plus 1 ms, preserving monotonic timestamps even when the service clock moves back.

Booking range filters and `findBlocking` use half-open interval overlap (`&&`),
including bookings that fully contain the query window. `findBlocking` uses
blocked bounds including buffers, and empty resource IDs return `{ blocked: [] }`.
Pass a positive safe integer as `maxPerResource` to bound the number of matching
allocations for each distinct resource. PostgreSQL returns every matching range
on success and raises `VALIDATION_FAILED` with reason `busy_ranges_too_large`
when any resource exceeds the budget. Omitting the option returns all matches.

A hold stops reserving capacity at its deadline, `hold_expires_at`. From then on
`findBlocking` and `countForLimits` ignore it and the command function lets
another booking take its slot, although its row still reads `held`.
`listDueHolds` returns such holds, and `maintenance.expireHolds()` on the client
records the `expired` status and event. Queries you write against `bookings`
must apply the same rule: a `held` row whose `hold_expires_at` has passed is no
longer a reservation.

Metadata nesting is capped at 64 levels (`metadata_too_deep`); rolling booking
windows are capped at 3,660 days at write.

Instants round-trip as UTC `Z` strings with milliseconds. Sub-millisecond stored
timestamps fail decoding instead of silently losing precision.
Direct `adapter.execute` calls accept the SDK's ISO instant forms in protocol
timestamp fields. For example, `2026-02-10T09:00Z` is sent to PostgreSQL as
`2026-02-10T09:00:00.000Z`. Strings inside metadata and event payloads retain
their original representation.

Storage mappings:

- Null `slot_interval_minutes` reads as `durationMinutes`.
- `booking_window` is `NOT NULL DEFAULT '{"kind":"rolling","days":365}'`.
  Omitting it in SQL uses that rolling window; explicit null is rejected. Readers
  remain strict if corrupt rows contain null.
- Null attendee `name` or `email` fails with `ADAPTER_ERROR` and
  `details.reason: "row_decode_failed"`.
- An input attendee `role: null` is stored and returned as `"attendee"`.
- A null assignment schedule stays null; configuration updates preserve creation
  time and replace complete supplied child aggregates.

### Command results

Commands return `CommandResult`. Success is
`{ ok: true, replayed, bookingId, affected }`. `affected` counts logical root
targets: one for a fresh create, reschedule, status/configuration change, schedule
delete, or override merge (including an empty overrides array). Purge counts
deleted claims. Configuration/purge successes use `bookingId: null`. A replay
returns the stored booking ID with `replayed: true, affected: 0`, without another
mutation or event; the service hydrates the **current** booking rather than the
original response. Expired claims are hidden from reads; replacement and purge
use inclusive expiry boundaries. Purge clamps its cutoff to storage time.

Supported commands are `booking.create`, `booking.createRoundRobin`, `booking.reschedule`,
`booking.setStatus`, `resource.upsert`, `schedule.upsert`, `schedule.delete`,
`schedule.setOverrides`, `bookingType.upsert`, and `idempotency.purgeExpired`.
The service passes `expectedVersion` on schedule deletion. A mismatch returns
`version_mismatch` and leaves the schedule intact. Booking commands check
`admission.noticeThrough` inclusively and `originalStartsAt` exclusively after replay
lookup. Missed cutoffs return `min_notice` and `booking_started` respectively.

The `adapter.blocks` extension reads active overlaps. Command wire version 13 covers
`block.create`, `block.cancel` and `admission.gapMinutes`. Version 14 adds
`block.reschedule`, whose `block` contains the ID and both new bounds. Resource
locks and row versions serialize block and booking admissions. A stale snapshot at
repeatable read aborts instead of admitting conflicting work. The gap is transient.
Transactions and idempotency claims have the same scope as booking writes.

Configuration upserts accept optional `expectedVersion`; stale versions fail
atomically. `expectedVersion: 0` makes upserts insert-only; positive values guard
an existing version. `schedule.upsert` can also set `defaultForResourceId`
atomically and then requires `resourceUpdatedAt`, the operation instant used to
stamp the resource update.

`schedule.setOverrides` merges by date: submitted dates replace stored dates,
empty intervals close a date, and other dates remain. An empty overrides array
retains all dates. Every successful call bumps the schedule version and stamps
command time via required `updatedAt`. Optional positive `expectedVersion` protects against lost updates;
zero is invalid. Reactivating a cancelled booking rechecks overlap protection.

Unknown booking event types are rejected on write and readers remain strict.
When a new event type is added, upgrade every instance before writing that
type, so older readers cannot encounter events they cannot decode.

### Expected failures

Expected failures are values, `{ ok: false, reason }`. Service-level error
translation belongs to `@makerkit/booking`:

| Adapter result / context                                                                                              | Service error                                              |
| --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `conflict` on booking overlap                                                                                         | `SLOT_UNAVAILABLE`                                         |
| `conflict` on `schedule.delete` (schedule still referenced)                                                           | `VALIDATION_FAILED`, reason `schedule_in_use`              |
| `version_mismatch` on insert-only upsert (`expectedVersion: 0`)                                                       | `VALIDATION_FAILED`, reason `entity_exists`, path `["id"]` |
| `version_mismatch` on guarded update, including `schedule.setOverrides`                                               | `VERSION_CONFLICT`                                         |
| `slug_taken` on booking-type upsert                                                                                   | `VALIDATION_FAILED`, reason `slug_taken`, path `["slug"]`  |
| `idempotency_mismatch`                                                                                                | `IDEMPOTENCY_KEY_REUSED`                                   |
| `not_found`                                                                                                           | `NOT_FOUND`                                                |
| `booking_limit_reached`                                                                                               | `SLOT_UNAVAILABLE`, reason `booking_limit_reached`         |
| `min_notice`                                                                                                          | `MIN_NOTICE_VIOLATION`                                     |
| `booking_started`, `hold_expired`, `hold_not_due`, `hold_invalid_state`, `approval_expired`, `approval_invalid_state` | `INVALID_TRANSITION`, with the same reason                 |
| `approval_policy_changed`                                                                                             | `VERSION_CONFLICT`, reason `approval_policy_changed`       |
| `approval_hold_unsupported`                                                                                           | `VALIDATION_FAILED`, reason `approval_hold_unsupported`    |

Failure reasons are growable; consumers need a default branch. In addition to
schedule deletion's reference conflict, SQLSTATE `23P01` for
`allocations_no_overlap` maps to conflict.

### Thrown errors

The adapter throws `BookingError` with `details: { reason, value }`. Database
failures are sanitized: no SQL, parameters or driver messages.

| Code                          | `details.reason`                                  | When                                                                                                                                           |
| ----------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`           | `invalid_source`                                  | The factory argument is not an executor.                                                                                                       |
| `VALIDATION_FAILED`           | `invalid_schema`                                  | The `schema` option is not a valid schema name.                                                                                                |
| `VALIDATION_FAILED`           | `invalid_clock`                                   | The clock has no `now()`, or `now()` returns no valid `Date`.                                                                                  |
| `VALIDATION_FAILED`           | `transaction_unsupported`                         | `{ transaction }` on a query-only adapter, or a clocked hold or approval command without a transaction.                                        |
| `VALIDATION_FAILED`           | `invalid_transaction`                             | The handle is malformed or its callback has settled.                                                                                           |
| `VALIDATION_FAILED`           | `invalid_text`, `invalid_cursor`, `invalid_limit` | Malformed read or command text, cursor or page limit.                                                                                          |
| `VALIDATION_FAILED`           | `busy_ranges_too_large`, `metadata_too_deep`      | A `findBlocking` budget or the metadata depth cap was exceeded.                                                                                |
| `VALIDATION_FAILED`           | `idempotency_clock_skew`                          | A keyed operation whose expiry is already past. Pass the service's clock to the adapter, or keep the service clock aligned with database time. |
| `CONCURRENCY_RETRY_EXHAUSTED` | `transaction_retry_exhausted`                     | Owned retries ran out, or a joined command hit a definite abort. `retryable` is `true`. For joined commands, retry the entire transaction.     |
| `ADAPTER_ERROR`               | `driver_error`                                    | An unexpected driver failure.                                                                                                                  |
| `ADAPTER_ERROR`               | `transaction_rolled_back`                         | PostgreSQL turned the commit of an owned transaction into a rollback.                                                                          |
| `ADAPTER_ERROR`               | `transaction_cleanup_failed`                      | Closing a savepoint failed. Discard the affected session.                                                                                      |
| `ADAPTER_ERROR`               | `command_invalid`                                 | A malformed low-level command payload.                                                                                                         |
| `ADAPTER_ERROR`               | `row_decode_failed`                               | A stored row does not match the expected shape.                                                                                                |

Only the documented `{ transaction }` call option is forwarded; schema selection
belongs to factory options.

## Application-owned Drizzle migrations

`export --drizzle-kit <dir>` writes `NNNN_booking_vN.sql`, where `N` is the latest
Booking migration version, and adds its entry to `<dir>/meta/_journal.json` using
the PostgreSQL version-7 custom-migration layout. It starts at index zero for an
empty directory, or appends after the existing journal entries. It preserves
existing entries, SQL and snapshots. Custom SQL adds no generated schema snapshot.
After an upgrade, export again: a journal whose booking export is older (a bare
`NNNN_booking` is version 1) gets a new entry, whose script applies only the
pending migrations. It refuses unsupported journals, an export of the latest
version, conflicting output files and symlinks in output paths. Review and commit
both generated files with your application's migrations.

Apply the complete SQL file inside the application's migration transaction on
one session. The output deliberately contains no `BEGIN` or `COMMIT`; it takes
the shared transaction advisory lock and atomically validates/records booking's
canonical migration checksums. Configure your migration runner accordingly.

Do not run other generators or edit the journal concurrently with export. The
exporter's `.booking-export.lock` serializes other booking exporters; if a
process is killed, inspect its artifacts and remove its stale lock/temp file
before retrying. Existing files are never silently replaced with new SQL.

A refused export fails with `ADAPTER_ERROR` and one of these reasons:

| Reason                       | Meaning                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------- |
| `export_locked`              | `.booking-export.lock` exists. Confirm no export is running, then remove it. |
| `export_conflict`            | The journal already exports the latest version.                              |
| `export_journal_unsupported` | The journal is not a PostgreSQL version-7 journal with consistent entries.   |
| `export_path_unsafe`         | The output path contains a symlink or a non-directory.                       |
| `export_failed`              | Another filesystem failure, including an output file that already exists.    |

Exclude the booking schema from Drizzle's schema management, for example in
`drizzle.config.ts` when the application owns only `public`:

```ts
const drizzleConfig = {
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  schemaFilter: ["public"],
};

export default drizzleConfig;
```

List only application-owned schemas in `schemaFilter`, excluding `booking` or
your custom booking schema. Drizzle schema generation/push cannot preserve the
exclusion constraint. Read-only joins may use the `@makerkit/booking-drizzle/schema`
schema objects; they do not transfer migration ownership.

## Sessions and privileges

`migrate` needs a root executor with `transaction` and refuses to run above READ
COMMITTED (`UNSUPPORTED_ISOLATION`). It serializes concurrent installers with a
transaction-scoped advisory lock, so `fromPg(pool)` is safe: the lock ends with the
transaction. HTTP executors without `transaction` and transaction poolers are
unsupported for installation. `checkSchema()` performs a read-only startup
compatibility check; follow its migration instruction when it raises `SCHEMA_OUTDATED`.

Installation credentials need DDL privileges and permission to provision
`btree_gist`, or an administrator must install that extension first. An existing
extension namespace is resolved explicitly. Provisioning failure rolls back;
never remove the exclusion constraint as a workaround. Application request
credentials need not have installation privileges. PGlite consumers must load
its `btree_gist` extension explicitly; it does not replace real PostgreSQL
integration or concurrency testing.

### Command execution privileges

`execute_command(jsonb)` runs as `SECURITY INVOKER`, with a fixed
`pg_catalog, pg_temp` search path and qualified booking tables. Its installer
revokes execution from `PUBLIC` and every non-owner grantee in the function ACL,
including arbitrary roles granted execution through default privileges.
Installation does not create application roles. Function ownership retains execution.

After installing the command function, run the following as the schema/table
owner for an existing trusted server role (here named `booking_server`):

```sql
GRANT USAGE ON SCHEMA booking TO booking_server;
GRANT EXECUTE ON FUNCTION booking.execute_command(jsonb) TO booking_server;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  booking.resources,
  booking.resource_blocks,
  booking.schedules,
  booking.schedule_rules,
  booking.schedule_overrides,
  booking.booking_types,
  booking.booking_type_assignments,
  booking.bookings,
  booking.allocations,
  booking.attendees,
  booking.booking_events,
  booking.idempotency_keys
TO booking_server;
GRANT SELECT ON TABLE booking.schema_migrations TO booking_server;
```

Replace `booking` with your quoted custom schema name when applicable. The
invoker needs table privileges as well as function execution; no sequence grants
are needed. Keep this role's credentials in server code, which authorizes each
request and supplies its tenant. The function accepts commands for any tenant.
Do not grant this role's membership to browser-facing roles. Review other role
memberships and default privileges too: PostgreSQL permissions are additive,
so an execution grant inherited from another role still permits calls. The
initial installation revokes direct execution from non-owners and `PUBLIC`.
Grant execution to the server after installation. Rerunning the same migration
preserves existing grants.

### Webhook outbox

Every booking event gets an `outbox_position`, a per-tenant sequence that
[`@makerkit/booking-webhooks`](../webhooks/README.md) dispatchers read in order.
The version 1 installation creates the position trigger and the dispatcher
tables (`booking_event_heads`, `booking_webhook_cursors`). Apply it before
starting dispatchers.

- Positions follow commit order within a tenant. Assigning one locks the tenant's
  `booking_event_heads` row until the transaction ends, so event-writing
  transactions of one tenant commit one after another.
- A recurring series stages its events until all occurrences hold their resource
  locks. The final command assigns positions and rechecks the earliest deadline
  before commit. Events still staged at commit are published then.
- All supported booking mutations append events through the booking command.
  Direct editing, deleting, truncating or upserting into the event log is
  unsupported.

A trusted dispatcher role can use the following grants after installation. Replace the example names with the configured schema and worker role.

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

Booking server roles retain their existing grants. The trigger assigns positions through a private function with a pinned search path. The dispatcher requires no booking-write access, and application-facing roles require no direct privileges on counters or cursors.

## Testing

`createTestBooking()` from `@makerkit/booking-postgres/testing` returns a booking
service on an in-process PGlite database with the real migrations applied, so
application tests need no Docker. Install `@electric-sql/pglite` as a dev
dependency. It accepts the `createBooking` options except `adapter`, plus `schema`,
and passes `clock` to its adapter too.

<!-- snippet:reset -->

```typescript
import { isBookingError } from "@makerkit/booking";
import { createTestBooking } from "@makerkit/booking-postgres/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";

const clock = fakeClock("2027-03-01T08:00:00Z");
const booking = await createTestBooking({ clock });

try {
  const clinic = booking.forTenant("clinic");
  const doctor = await clinic.resources.create({ kind: "person", name: "Dr. Rossi" });

  await clinic.schedules.create({
    resourceId: doctor.id,
    name: "Office hours",
    timeZone: "Europe/London",
    isDefault: true,
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });

  const visit = await clinic.bookingTypes.create({
    name: "Consultation",
    durationMinutes: 30,
    assignments: [{ resourceId: doctor.id }],
  });

  const slot = { bookingTypeId: visit.id, startsAt: "2027-03-01T10:00:00Z" };
  await clinic.bookings.create(slot);

  // The same slot again is refused by the exclusion constraint, as in production.
  const second = await clinic.bookings.create(slot).catch((error: unknown) => error);
  console.assert(isBookingError(second, "SLOT_UNAVAILABLE"));

  // The service, the adapter and the executor share one database.
  const { rows } = await booking.executor.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM booking.bookings WHERE tenant_id = $1",
    ["clinic"],
  );
  console.assert(rows[0]?.count === 1);
} finally {
  await booking.close();
}
```

The result also exposes `adapter` for adapter-level assertions. PGlite is a single
session: prove concurrency against real PostgreSQL. The
[Booking guide](../../README.md) compares this helper with the memory adapter.
