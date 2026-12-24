# @makerkit/stack-kit

![MakerKit Stack Kit · @makerkit/stack-kit](../../docs/artwork/stack-kit/stack-kit-wide.svg)

Shared building blocks for the Stack libraries: one error base class, ID and cursor helpers, a
retry policy, a driver-neutral SQL executor, schema-templated migrations and a PGlite test
database. [The conventions](../../docs/conventions.md) say which library rules rely on each one.

| Entry point                           | Contents                                                                       | Runtime dependencies                   |
| ------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------- |
| `@makerkit/stack-kit`                 | `StackError`, guards, JSON types, `Clock`, IDs, retry policy, cursors          | none (Workers, browsers, Node, Deno)   |
| `@makerkit/stack-kit/sql`             | `SqlExecutor`, `sql` template, schema names, migrations, `assertReadCommitted` | none (Web Crypto for checksums)        |
| `@makerkit/stack-kit/sql/pg`          | `fromPg(poolOrClient)`                                                         | `pg` (optional peer)                   |
| `@makerkit/stack-kit/sql/postgres-js` | `fromPostgresJs(sql)`                                                          | `postgres` (optional peer)             |
| `@makerkit/stack-kit/sql/pglite`      | `fromPGlite(db)`                                                               | `@electric-sql/pglite` (optional peer) |
| `@makerkit/stack-kit/testing`         | `createTestDatabase`, `fakeClock`                                              | `@electric-sql/pglite` (optional peer) |
| `@makerkit/stack-kit/testing/clock`   | `fakeClock`, `FakeClock`                                                       | none                                   |

In an application, use it to give a Stack library a connection to your database
([executors](#executors)), install the library's schema ([migrations](#migrations)) and test
against an in-memory database ([testing](#testing)). Library authors also build on the error, ID,
cursor and SQL helpers.

```sh
pnpm add @makerkit/stack-kit pg
pnpm add -D @electric-sql/pglite
```

Install only the driver you use; the other peers are optional. `@electric-sql/pglite` is needed
only for `@makerkit/stack-kit/sql/pglite` and `@makerkit/stack-kit/testing`.

## Errors

Each library declares one error class and builds its guard with `createErrorGuard`. The guard
checks a `Symbol.for` brand and the class name, so it recognizes errors from a second loaded copy
of the library, and it narrows `code`.

```ts
import { createErrorGuard, isStackError, StackError } from "@makerkit/stack-kit";

export type ApprovalsErrorCode = "NOT_FOUND" | "INVALID_INPUT";

export class ApprovalsError extends StackError<ApprovalsErrorCode> {
  override readonly name = "ApprovalsError";
}

export const isApprovalsError = createErrorGuard<ApprovalsError>("ApprovalsError");

// The library throws its class with a stable code, a message and JSON-safe details.
export function invalidInput(path: string, reason: string): ApprovalsError {
  return new ApprovalsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

// A caller narrows on the code. toJSON() leaves out the stack and the cause.
export function toHttpError(error: unknown): { status: number; body: unknown } {
  if (isApprovalsError(error, "NOT_FOUND")) return { status: 404, body: error.toJSON() };
  if (isApprovalsError(error, "INVALID_INPUT")) return { status: 400, body: error.toJSON() };
  if (isStackError(error) && error.retryable) return { status: 503, body: error.toJSON() };
  throw error;
}
```

The constructor takes `(code, message, { details?, retryable?, cause? })`. `details` is
deep-copied through JSON at construction. `retryable` defaults to `false`. `toJSON()` returns
`name`, `code`, `message`, `details` and `retryable`, never `stack` or `cause`.
`isStackError(error, code?)` recognizes any Stack error.

### Codes this package throws

The functions in this package throw a plain `StackError`. Test for one with
`isStackError(error, code)`. `StackKitErrorCode` is the union of these codes.

| Code                          | Thrown when                                                                                                                                                           |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INVALID_INPUT`               | A runtime argument failed validation. `details` is `{ path, reason }`.                                                                                                |
| `INVALID_SCHEMA`              | A schema name is not a string, is malformed or is reserved. `details` is `{ path, reason }`.                                                                          |
| `UNSUPPORTED_ISOLATION`       | `assertReadCommitted` or `migrate` ran outside a transaction or at another level than READ COMMITTED.                                                                 |
| `TRANSACTION_CLOSED`          | A transaction or savepoint executor was used after its callback settled.                                                                                              |
| `TRANSACTION_ROLLED_BACK`     | PostgreSQL rolled a transaction back at COMMIT because a statement had failed and the callback swallowed the error.                                                   |
| `DATABASE_ERROR`              | The connection failed during a transaction, or a rollback or the release of a pooled client failed. `details.reason` says which, and the driver error is the `cause`. |
| `MIGRATION_CHECKSUM_MISMATCH` | An applied migration's SQL differs from the code's.                                                                                                                   |
| `MIGRATION_HISTORY_INVALID`   | The ledger has a gap, a renamed migration or a version the code does not know.                                                                                        |
| `MIGRATION_FAILED`            | A pending migration's SQL failed and the run rolled back. The driver error is the `cause`.                                                                            |
| `SCHEMA_UNMANAGED`            | The schema holds objects but no ledger, or its `schema_migrations` is another tool's table, view or other relation.                                                   |
| `BASELINE_SCHEMA_EMPTY`       | `baseline` named a schema that is missing or holds nothing but a ledger.                                                                                              |
| `SCHEMA_OUTDATED`             | `checkSchema` found the schema, its ledger or a required migration missing. `details` is `{ reason, schema, namespace, requiredVersion, actualVersion }`.             |
| `PERMANENT_FAILURE`           | A host callback threw `PermanentFailure`.                                                                                                                             |

## IDs, time, retries and cursors

- `assertId(value, field, fail?)` accepts 1–255 UTF-16 code units, well-formed, with no control
  characters. `fail` builds the library's own `INVALID_INPUT` error from `{ path, reason }`;
  the rejected value is never included. Without `fail` it throws a `StackError` with code
  `INVALID_INPUT`. `validateId(value)` returns the reason or `null`.
- `Clock` is `{ now(): Date }`; `systemClock` reads the host clock.
- `retryDelay(policy, attempt)` returns the delay after failed attempt `attempt`, or `null` when
  no attempt remains. `defaultRetryPolicy` makes 5 attempts, waiting 30 s, 1 min, 2 min and
  4 min, with single delays capped at 1 h. A host callback throws `PermanentFailure` to skip the
  remaining attempts; workers test for it with `isPermanentFailure`.
- `encodeCursor(position)` makes an opaque base64url string from a JSON object.
  `decodeCursor(cursor, isPosition?)` returns `null` for anything malformed. Cursors are not
  signed: re-check authorization when one comes back.

A list entry point validates the tenant ID and decodes the cursor it issued earlier:

```ts
import { assertId, decodeCursor, encodeCursor, StackError } from "@makerkit/stack-kit";
import type { JsonObject } from "@makerkit/stack-kit";

type Position = { createdAt: string; id: string };

const isPosition = (value: JsonObject): value is Position =>
  typeof value.createdAt === "string" && typeof value.id === "string";

// A library returns its own error class here; see Errors.
const invalid = (issue: { path: string; reason: string }) =>
  new StackError("INVALID_INPUT", `Invalid ${issue.path}.`, { details: issue });

export function readListInput(input: { tenantId: unknown; cursor?: string | null }) {
  assertId(input.tenantId, "tenantId", invalid); // reason: "empty", "too_long", ...
  const after = input.cursor == null ? null : decodeCursor(input.cursor, isPosition);
  if (input.cursor != null && after === null)
    throw invalid({ path: "cursor", reason: "malformed" });
  return { tenantId: input.tenantId, after }; // tenantId is narrowed to string
}

// The cursor for the next page: an unpadded base64url string, "eyJjcmVhdGVkQXQi…".
export const nextCursor = (last: Position) =>
  encodeCursor({ createdAt: last.createdAt, id: last.id });
```

A `RetryPolicy` has four fields. The delay after failed attempt `n` is
`min(maxDelayMs, initialDelayMs * multiplier ** (n - 1))`.

| Field            | Meaning                                                    | `defaultRetryPolicy` |
| ---------------- | ---------------------------------------------------------- | -------------------- |
| `maxAttempts`    | Total attempts, including the first. `1` disables retries. | `5`                  |
| `initialDelayMs` | Delay after the first failed attempt.                      | `30_000`             |
| `maxDelayMs`     | Upper bound on any single delay.                           | `3_600_000`          |
| `multiplier`     | Growth factor per further attempt, at least 1.             | `2`                  |

A sender marks a failure that retrying cannot fix, and a worker asks the policy when to try again:

```ts
import {
  defaultRetryPolicy,
  isPermanentFailure,
  PermanentFailure,
  retryDelay,
  systemClock,
} from "@makerkit/stack-kit";
import type { Clock, RetryPolicy } from "@makerkit/stack-kit";

export async function sendReceipt(email: string, invoiceId: string): Promise<void> {
  const response = await fetch("https://mail.example.com/send", {
    method: "POST",
    body: JSON.stringify({ to: email, template: "receipt", invoiceId }),
  });
  if (response.status === 422) throw new PermanentFailure("Recipient rejected.");
  if (!response.ok) throw new Error(`The mail API responded ${response.status}.`);
}

// `attempt` is the number of the attempt that just failed, starting at 1.
export function afterFailure(
  error: unknown,
  attempt: number,
  retry: RetryPolicy = defaultRetryPolicy,
  clock: Clock = systemClock,
): { status: "retry"; retryAt: Date } | { status: "failed" } {
  if (isPermanentFailure(error)) return { status: "failed" };
  const delayMs = retryDelay(retry, attempt); // 30_000, 60_000, 120_000, 240_000, then null
  if (delayMs === null) return { status: "failed" };
  return { status: "retry", retryAt: new Date(clock.now().getTime() + delayMs) };
}

// Three attempts, waiting 5 s and then 10 s. A malformed policy throws INVALID_INPUT.
export const quickRetry: RetryPolicy = {
  maxAttempts: 3,
  initialDelayMs: 5_000,
  maxDelayMs: 60_000,
  multiplier: 2,
};
```

## SQL

`@makerkit/stack-kit/sql` builds parameterized queries, defines the executor that every Stack
Postgres store takes, and runs migrations.

```ts
import { ident, joinSql, sql, unsafeRawSql, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

async function listRequests(
  executor: SqlExecutor,
  options: { schema?: string },
  tenantId: string,
  ids: string[],
  newestFirst: boolean,
) {
  const schema = validateSchemaName(options.schema, "approvals");
  const filters = joinSql([sql`tenant_id = ${tenantId}`, sql`id = ANY(${ids})`], sql` AND `);
  // Raw text goes in only through unsafeRawSql. Pass it constants, never input.
  const direction = unsafeRawSql(newestFirst ? "DESC" : "ASC");
  const query = sql`SELECT id FROM ${ident(schema, "request")} WHERE ${filters} ORDER BY id ${direction} LIMIT ${50}`;
  // query.text: SELECT id FROM "approvals"."request" WHERE tenant_id = $1 AND id = ANY($2) ORDER BY id DESC LIMIT $3
  return (await executor.query<{ id: string }>(query.text, query.values)).rows;
}
```

Every interpolated value is bound as `$n`; nested fragments are spliced and renumbered. An
interpolated `undefined` throws `INVALID_INPUT`: pass `null`.
`ident(...)` double-quotes identifiers. `unsafeRawSql(text)` is the only way to splice raw
text. `isSqlFragment(value)` recognizes fragments, including those built by another loaded copy of
this package. `validateSchemaName(name, defaultName)` enforces `^[A-Za-z_][A-Za-z0-9_]{0,62}$` and
rejects `public`, `information_schema` and `pg_*`. It returns the name, or `defaultName` when
`name` is `undefined`, and throws `INVALID_SCHEMA` otherwise.

### Executors

`SqlExecutor` is `query(sql, params) → { rows }` plus optional `transaction(fn)` and
`savepoint(fn)`. Its TSDoc states the contract. With no parameters, the text may hold several
statements and the rows come from the last one.

Build one executor from your driver and pass it to every library's store. You own the pool,
client or database and close it yourself. Pick one of the three:

```ts
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import postgres from "postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";

const databaseUrl = process.env.DATABASE_URL ?? "postgres://localhost:5432/app";

// node-postgres: a Pool, or a connected Client or PoolClient that you hold.
const pool = new pg.Pool({ connectionString: databaseUrl });
const fromPool = fromPg(pool);

// postgres.js. Behind a transaction pooler such as PgBouncer, create it with { prepare: false }.
const client = postgres(databaseUrl);
const fromClient = fromPostgresJs(client);

// PGlite: PostgreSQL in the same process, for tests and local tools.
const database = new PGlite();
const fromDatabase = fromPGlite(database);

const { rows } = await fromPool.query<{ id: string }>(
  "SELECT id FROM approvals.request WHERE tenant_id = $1",
  ["org_acme"],
);
```

| Adapter          | Transactions                                                                                                      | Savepoints                                           |
| ---------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `fromPg(pool)`   | Borrows one client per transaction; destroys it when BEGIN, COMMIT or ROLLBACK fails or the client emits `error`. | `SAVEPOINT` statements                               |
| `fromPg(client)` | Runs on the caller's connected client; root queries wait while a transaction is open.                             | `SAVEPOINT` statements                               |
| `fromPostgresJs` | `sql.begin()`; any failed statement rejects the transaction with the driver error.                                | postgres.js `savepoint()`                            |
| `fromPGlite`     | `db.transaction()`; one session, so transactions run one at a time.                                               | `SAVEPOINT` statements                               |
| `fromDrizzle`    | `db.transaction()`, or joins a Drizzle transaction you opened.                                                    | `SAVEPOINT` statements, or postgres.js `savepoint()` |

The adapters do not normalize type parsing. For example `int8` is a string in node-postgres and
postgres.js, and a number or `BigInt` in PGlite. Cast in SQL (`::int`, `::text`) where it matters.

### Drizzle

If your application uses Drizzle ORM, `fromDrizzle` from `@makerkit/stack-kit/sql/drizzle` lets
a Stack library write in the same transaction as your Drizzle code. Install `drizzle-orm` with
its node-postgres or postgres.js driver; both also work behind Cloudflare Hyperdrive.

```ts
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { fromDrizzle } from "@makerkit/stack-kit/sql/drizzle";

const db = drizzle({ client: new pg.Pool({ connectionString: process.env.DATABASE_URL }) });

// A Drizzle database gives a root executor, for stores and migrations.
const executor = fromDrizzle(db);

await db.transaction(async (tx) => {
  await tx.execute(sql`UPDATE billing.invoice SET status = 'paid' WHERE id = ${"inv_1"}`);
  // A Drizzle transaction gives an executor bound to it: pass it to a library's
  // inTransaction(), and Drizzle commits or rolls back both writes together.
  const inTx = fromDrizzle(tx);
  await inTx.query("INSERT INTO billing.receipt (invoice_id) VALUES ($1)", ["inv_1"]);
});
```

- Drizzle numbers parameters itself, so each occurrence of a reused placeholder is bound
  separately and PostgreSQL infers its type from its own context. Cast an occurrence that has
  none: `$1::text IS NULL OR name = $1`.
- Driver errors reach you unwrapped, with their SQLSTATE `code`, rather than as Drizzle's
  `DrizzleQueryError`, whose message would carry the parameter values.
- Pass a Drizzle PGlite database or its transaction to `fromDrizzle`. Parameterless scripts
  use PGlite's `exec` on the active client, bypassing Drizzle's prepared statements and logger.
  Inside a transaction use the callback's transaction only. PGlite has one session.

### Transactions and savepoints

`transaction(fn)` resolves after COMMIT with the callback's value. When the callback throws, the
transaction rolls back and the error propagates unchanged. To commit a library's write with your
own, pass the callback's `tx` to that library's `inTransaction(tx)`.

```ts
import { assertReadCommitted, withSerializedSavepoint } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

async function markInvoicePaid(
  executor: TransactionalSqlExecutor,
  tenantId: string,
  invoiceId: string,
) {
  return executor.transaction(async (tx) => {
    // Throws UNSUPPORTED_ISOLATION when the database default is not READ COMMITTED.
    await assertReadCommitted(tx);

    const { rows } = await tx.query<{ id: string }>(
      "UPDATE billing.invoice SET status = 'paid' WHERE tenant_id = $1 AND id = $2 RETURNING id",
      [tenantId, invoiceId],
    );
    if (rows.length === 0) return { status: "not_found" as const };

    // A failed statement inside a savepoint rolls back only the savepoint, so the
    // transaction can still commit. Here a receipt that already exists is not an error.
    const receipt = await withSerializedSavepoint(tx, (savepoint) =>
      savepoint.query("INSERT INTO billing.receipt (tenant_id, invoice_id) VALUES ($1, $2)", [
        tenantId,
        invoiceId,
      ]),
    ).then(
      () => "recorded" as const,
      () => "already_recorded" as const,
    );

    return { status: "paid" as const, receipt };
  });
}
```

- A transaction whose error was swallowed inside the callback, outside a savepoint, never reports
  success: node-postgres and PGlite reject with `TRANSACTION_ROLLED_BACK` (node-postgres checks
  the COMMIT command tag), postgres.js with the original driver error.
- Transaction-bound executors reject with `TRANSACTION_CLOSED` once their callback settles; a
  savepoint's executor also closes with its transaction, even when its callback was not awaited.
- A savepoint whose callback settles after its transaction ended rejects with
  `TRANSACTION_CLOSED` on every adapter, with the callback's error as `cause` when it rejected.
- With a single client or PGlite, use only the callback's executor inside a transaction: a root
  query there would wait for itself.

`assertReadCommitted(tx)` throws `UNSUPPORTED_ISOLATION` unless `tx` is inside a READ COMMITTED
transaction: details `{ isolation, reason: "isolation_level" }` for another level, or
`{ isolation: null, reason: "no_transaction" }` for an autocommit executor such as a root pool.

`isInTransaction(tx)` checks for an open transaction at any isolation level using a
savepoint. It returns `false` for autocommit and propagates other errors, including use
of a closed executor. A custom executor must keep queries on the same connection.

### Sessions and wrappers

`executor[sqlSession]` is an opaque, frozen token that names the database session the executor
runs on. Compare it with `===`. It grants no access to the connection. Native transaction and
savepoint executors over one connection carry the same token, as do the root executors of
`fromPg(client)` and `fromPGlite`; a pool's root executor has none. Libraries that must not
interleave work on one session, such as Bulk Operations' savepoints, queue on it. A
hand-written executor over one connection sets an object of its own, one per connection. The
key is a string constant rather than a symbol, so executors typed by different installed copies
of this package still agree.

A wrapper copies the token from the executor it wraps and forwards the driver's `savepoint`:

```ts
import { sqlSession } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

function withQueryLog(tx: SqlExecutor): SqlExecutor {
  const savepoint = tx.savepoint?.bind(tx);
  return {
    [sqlSession]: tx[sqlSession],
    query: (text, params) => {
      console.debug(text);
      return tx.query(text, params);
    },
    ...(savepoint ? { savepoint: (work) => savepoint((inner) => work(withQueryLog(inner))) } : {}),
  };
}
```

`runOnSession(tx, work)` queues cooperating operations on the same connection.
`withSerializedSavepoint(tx, work)` keeps that queue reserved through rollback or
release. It uses the executor's `savepoint` when there is one and `SAVEPOINT` statements
otherwise. The callback and its descendants use a local session token within that
reservation. Inside the callback use the supplied savepoint executor directly. Await
completion before issuing unrelated SQL through the outer transaction.

### Migrations

```ts
import { defineMigrations } from "@makerkit/stack-kit/sql";

export const migrations = defineMigrations({
  namespace: "approvals",
  defaultSchema: "approvals",
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: "CREATE TABLE __SCHEMA__.request (tenant_id text NOT NULL, id text NOT NULL, PRIMARY KEY (tenant_id, id));",
    },
  ],
});
```

An application applies a library's set at deploy time and checks it at startup. Every function
takes `schema?`, which defaults to the set's `defaultSchema`.

```ts
import pg from "pg";
import { migrations } from "@makerkit/approvals/postgres";
import { isStackError } from "@makerkit/stack-kit";
import { checkSchema, migrate, plan, renderSql } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const executor = fromPg(pool);

// Read-only: { schema, namespace, version, applied, pending }. version is 0 on a fresh install.
const { version, pending } = await plan({ executor, migrations });
console.log(`At version ${version}, ${pending.length} pending.`);

// Applies the pending migrations in one transaction. A rerun applies nothing.
const result = await migrate({ executor, migrations });
console.log(
  result.version,
  result.applied.map((migration) => migration.name),
);

// At startup: resolves with { schema, namespace, version }, or throws when the schema is behind.
try {
  await checkSchema({ executor, migrations });
} catch (error) {
  // details: { reason, schema, namespace, requiredVersion, actualVersion }
  if (isStackError(error, "SCHEMA_OUTDATED")) console.error("Run migrate first.", error.details);
  throw error;
}

// For external migration tools: one SQL script that does what migrate does.
const script = await renderSql({ migrations });
```

- `__SCHEMA__` is replaced with the quoted schema. Migrations run with `search_path` set to the
  target schema, then `pg_catalog` and `pg_temp`, so unqualified names land in the schema;
  qualify them anyway.
- Checksums are SHA-256 over the unrendered text, so they are the same in every schema.
- `references: { CONVERSATIONS_SCHEMA: { default: "conversations" } }` in `defineMigrations` makes
  `__CONVERSATIONS_SCHEMA__` a token for another library's schema. Consumers pass
  `references: { CONVERSATIONS_SCHEMA: "chat" }` to `migrate` or `renderSql`; the token is rendered
  after hashing, so checksums do not depend on it. Unknown keys throw `INVALID_INPUT`.
  `defineMigrations` throws `INVALID_INPUT` (reason `undeclared_token`) for SQL holding a
  `__TOKEN__` that is neither the placeholder nor a declared reference, so a typo fails at
  startup rather than when the migration runs. The scan does not parse SQL: comments, string
  literals and quoted identifiers are checked too. A custom `placeholder` follows the same
  grammar as reference tokens.
- `migrate` needs a root executor with `transaction`. In one READ COMMITTED transaction it takes
  one database-wide `pg_advisory_xact_lock`, so every stack-kit migration run waits for the
  others, re-reads the history, creates the schema, runs the pending migrations, creates the
  ledger if needed and records them. Any failure rolls everything back.
- The ledger is `<schema>.schema_migrations(namespace, version, name, checksum, applied_at)`,
  the same columns as Booking's. Libraries that share a schema keep separate histories through
  `namespace`. A migration may create a compatible ledger itself, because `migrate` creates it
  after the migrations run.
- `migrate`, `plan` and `checkSchema` refuse with the codes listed under
  [Errors](#codes-this-package-throws). `plan` throws whenever `migrate` would refuse the history.
- `migrate({ executor, migrations, baseline: n })` records versions up to `n` without running
  them, for databases that already hold those objects. It is the only way to adopt a schema
  that has objects but no ledger. It throws
  `BASELINE_SCHEMA_EMPTY` and records nothing when the schema is missing or holds nothing but a
  ledger, which usually means a mistyped schema name. An empty schema that only has grants or
  default privileges counts as empty and installs normally without `baseline`. `baseline` does
  not check that the objects are the library's own: a schema holding only another library's
  tables (a shared schema, or the wrong library's schema) is baselined, and `checkSchema` then
  accepts it. Confirm the baselined versions' objects exist in the target schema first.
- `checkSchema` reads without locking and accepts well-formed history newer than the code, so old
  code keeps starting during a rolling deploy.
- `renderSql` returns one script with the same lock, validation and ledger writes. Run it inside
  one READ COMMITTED transaction (`psql -1`, or your tool's transaction); it has no transaction
  control of its own. Run statement by statement in autocommit, it raises `UNSUPPORTED_ISOLATION`
  before any DDL. It raises SQLSTATE `P0001` with the error code as `DETAIL`, and restores the
  caller's `search_path`.
- For a custom Drizzle migration file, use
  `await renderSql({ migrations, statementSeparator: "--> statement-breakpoint" })`.
  Write the returned SQL to the file Drizzle registered in its journal. The marker goes on
  its own line between top-level statements. Semicolons inside functions and migration
  bodies stay intact. Use a trusted, nonempty marker absent from the script. Run all
  statements in the same transaction.

## Testing

```ts
import { defineMigrations } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock } from "@makerkit/stack-kit/testing";

const migrations = defineMigrations({
  namespace: "billing",
  defaultSchema: "billing",
  migrations: [
    {
      version: 1,
      name: "0001_init",
      sql: "CREATE TABLE __SCHEMA__.invoice (id text PRIMARY KEY, due_at timestamptz NOT NULL);",
    },
  ],
});

const db = await createTestDatabase({ migrations });
const clock = fakeClock("2026-03-01T09:00:00Z");
try {
  await db.executor.query("INSERT INTO billing.invoice (id, due_at) VALUES ($1, $2)", [
    "inv_1042",
    "2026-03-01T10:00:00Z",
  ]);

  clock.advance(2 * 60 * 60_000); // 11:00 now; clock.set(instant) jumps to an instant instead
  const { rows } = await db.executor.query<{ id: string }>(
    "SELECT id FROM billing.invoice WHERE due_at < $1",
    [clock.now().toISOString()],
  );
  console.log(rows); // [{ id: "inv_1042" }]
} finally {
  await db.close();
}
```

`createTestDatabase({ migrations, schema?, extensions? })` creates an in-memory PGlite database
and runs the real migrations. It returns `{ executor, close }`; pass `executor` to a library's
Postgres store. `migrations` is one set or an array of sets applied in order, and `schema` applies
to every set. Pass `extensions: { btree_gist }` from
`@electric-sql/pglite/contrib/btree_gist` for Booking. PGlite is one session, so locks never
contend there: prove concurrency and isolation against real PostgreSQL.

`fakeClock(start?)` starts at 2026-01-01T00:00:00.000Z unless told otherwise and moves only
through `advance(ms)` and `set(instant)`. Import it from `@makerkit/stack-kit/testing/clock` in
code that has no database, so that PGlite need not be installed.

## PGlite compatibility

Every Stack library's test helper applies its migrations through `createTestDatabase`, so each
schema runs on PGlite. These results are from `@electric-sql/pglite` 0.6.1, which reports
PostgreSQL 19.0.

| Feature                                                          | Result                                                                   |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pg_advisory_xact_lock`, `pg_try_advisory_xact_lock`             | OK; never contends, since PGlite has one session                         |
| `pg_advisory_lock` / `pg_advisory_unlock`                        | OK                                                                       |
| `SELECT … FOR UPDATE`, `SKIP LOCKED`, `FOR NO KEY UPDATE NOWAIT` | OK; never blocks                                                         |
| `clock_timestamp()`, `statement_timestamp()`                     | OK                                                                       |
| `current_setting('transaction_isolation')`                       | OK, `read committed` by default; `SET TRANSACTION ISOLATION LEVEL` works |
| `INSERT … ON CONFLICT DO UPDATE`, `jsonb` operators              | OK                                                                       |
| `gen_random_uuid()`, `hashtextextended`                          | OK (`int8` results arrive as `BigInt` when large)                        |
| `LISTEN` / `NOTIFY`, `pg_stat_activity`                          | OK                                                                       |

Tests that need a second session (lock waits, `SKIP LOCKED` contention, isolation anomalies) stay
on real PostgreSQL.

## Development

```sh
pnpm exec vp run --filter @makerkit/stack-kit build
pnpm --filter @makerkit/stack-kit test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/stack-kit test:postgres
pnpm --filter @makerkit/stack-kit api-report
```

`build` is a Vite+ task, so it runs through `vp run`. `test:unit` runs the unit tests, with the
executor and migration suites on PGlite. `test:postgres` runs them on
node-postgres (pool and client) and postgres.js, plus the advisory-lock proof, in uniquely named
schemas that it drops afterwards. It skips with a hint when `STACK_TEST_DATABASE_URL` is unset and
fails when `CI` is set.
