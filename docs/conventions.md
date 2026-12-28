# Stack conventions

Status: accepted 2026-12-08. Every library under `libraries/` follows these rules. Each rule
names the mechanism that enforces it. Where a library deviates, its README says why.

The shared building blocks live in `@makerkit/stack-kit` (`libraries/stack-kit`). Libraries
reuse them rather than copying them.

## 1. Errors

- Each library exports one error class, `<Lib>Error extends StackError<<Lib>ErrorCode>`,
  plus the `<Lib>ErrorCode` literal union and an `is<Lib>Error(error, code?)` guard.
  - The guard narrows `code` and works across duplicate loaded copies of the package
    (brand check, not `instanceof`).
- Error instances follow these rules:
  - `name` equals the class name.
  - Codes are `UPPER_SNAKE` and stable; message wording is not part of the contract.
  - `details` is JSON-safe and holds no raw input values, secrets or personal data.
  - `retryable` marks transient failures.
  - `toJSON()` omits `stack` and `cause`.
- Runtime input validation throws `<Lib>Error("INVALID_INPUT")` with
  `details: { path, reason }`. Library code never throws bare `Error`, `TypeError` or
  `RangeError` for an expected condition.
  - Booking (`VALIDATION_FAILED`) and Forms (`INVALID_REQUEST` and others) keep their
    existing names for this code.
- Enforced by `tools/conventions.mjs`, which rejects `throw new Error(`, `new TypeError(` and
  `new RangeError(` in `src/` outside files ending in `.internal-assert.ts`.

## 2. Throw or return

- **Throw** when the caller's happy path cannot continue: not found, forbidden, invalid input,
  conflict, limit reached, unsupported isolation.
- **Return** a `{ status: ... }` union when the outcome is normal flow, not an error. Examples:
  - idempotent replay: `"duplicate"`, `"already_settled"`
  - worker polling: `"idle"`, `"lease_lost"`
  - a compare-and-set loss the caller is expected to retry: `"stale"`

  Status literals are `lower_snake`. The union always has a `status` key and never a bare
  boolean or bare string.

## 3. Database access

- Postgres adapters take a `SqlExecutor` from `@makerkit/stack-kit/sql`:
  - `query(sql, params) → { rows }`
  - optional `transaction(fn)` and `savepoint(fn)`
- Shipped executors:
  - `fromPg` from `@makerkit/stack-kit/sql/pg`
  - `fromPostgresJs` from `@makerkit/stack-kit/sql/postgres-js`
  - `fromPGlite` from `@makerkit/stack-kit/sql/pglite`
- Parameters are always bound. Callers that compose SQL use the `sql` tagged template,
  which yields `{ text, values }`. Raw SQL text from callers is accepted only through a
  function named `unsafe*`.
- To join a host transaction, pass the transaction-bound executor (inside the host's
  `transaction` callback) to the library's `inTransaction(tx)`. It returns the same client
  API bound to that transaction. Public methods never take a positional `tx` parameter.
- Code that relies on READ COMMITTED semantics calls `assertReadCommitted(tx)` and throws
  `UNSUPPORTED_ISOLATION` otherwise.

## 4. Schemas and migrations

- **The consumer chooses the PostgreSQL schema.**
  - Every Postgres adapter and migration function accepts `schema?: string`.
  - The default is the library's short name: `booking`, `forms`, `files`, `imports`,
    `bulk_operations`, `limits`, `notifications`, `messaging`, `entitlements`, `integrations`,
    `usage_metering`, `data_exports`, `approvals`, `conversations`, `shared_inbox`.
- Schema names must match `^[A-Za-z_][A-Za-z0-9_]{0,62}$`. Case is preserved, identifiers
  are always double-quoted, and `public`, `information_schema` and `pg_*` are rejected.
  - A dedicated schema keeps a library's objects out of ORM diffs and lets two
    installations coexist.
- Table names don't repeat a vendor or library prefix, because the schema already
  namespaces them. Use `notifications.notification`, not `makerkit_notification`.
  - Nothing in a schema, table, index or constraint name says `makerkit`.
- Migrations:
  - Each library exports `migrations` (a `MigrationSet` built with `defineMigrations`) from
    its Postgres entry point.
  - Each migration is SQL text with a `__SCHEMA__` placeholder, identified by
    `(namespace, version)`.
  - Its checksum is computed over the unrendered text, so it is the same whatever schema
    the consumer picks.
  - Applied migrations are immutable.
- `migrate({ executor, migrations, schema? })` from `@makerkit/stack-kit/sql`:
  - Takes a database-wide advisory lock.
  - Creates the schema and its `schema_migrations(namespace, version, name, checksum, applied_at)`
    ledger.
  - Verifies the checksums of applied migrations and applies the pending ones in one
    transaction.
- Related functions:
  - `plan(...)` reports applied and pending migrations without writing.
  - `renderSql(...)` returns plain SQL for external migration tools.
  - `checkSchema(...)` lets services fail fast at startup when the schema is behind.
- Keep preview schemas and upgrade SQL together in test fixtures. Apply the old schema,
  run the upgrade twice and compare the result with a fresh installation.

## 5. Tenancy and authorization

- The service is tenant-agnostic. `service.forTenant(tenantId)` returns the tenant-scoped
  client, and there is no implicit default tenant.
- The tenant and actor come from authenticated server context, never from request bodies.
- Authorization hooks receive one object, `{ actor, operation, ...resource }`, where
  `operation` is a literal union. The hook can return a reason for server logs.
- Callers can't tell an unauthorized resource from a missing one, so they can't enumerate
  resources. Each operation answers both cases with the same outcome:
  - Reads through `get*` return `null`.
  - A command throws `NOT_FOUND`, unless it already reports expected refusals as members of a
    documented status union (such as `{ status: "applied" | "duplicate" | "stale" }`). Then it
    returns one status for both cases, such as `{ status: "unavailable" }`, carrying nothing
    else, and never throws `NOT_FOUND` for them. Conversations and Shared Inbox commands do this.

## 6. Names and types

- Service factory: `create<Lib>(options)`. Postgres store factory:
  `postgres<Lib>Store(executor, { schema? })`, exported from `./postgres`.
- Export named types `<Lib>Service`, `<Lib>Client` and `<Lib>Store`. Public signatures
  never require `ReturnType<typeof …>`.
- Don't export names that shadow web or DOM globals: `Request`, `Response`, `Event`, `File`.
- Use literal generics where the consumer defines a vocabulary (plan features, approval
  decisions, form fields), so typos fail to compile.

## 7. Time, IDs and pagination

- Every library accepts `clock?: Clock` (`{ now(): Date }`).
  - Where the database decides time-based visibility, pass the clock's value to SQL as a
    parameter rather than mixing it with `now()` or `statement_timestamp()`.
  - When no clock is injected, the database clock is the default.
- Inputs accept `Date | string` (ISO 8601). Outputs are ISO 8601 UTC strings. Durations are
  milliseconds.
- Validate IDs with `assertId` from `@makerkit/stack-kit`: 1–255 UTF-16 code units,
  well-formed, no control characters. An ID accepted by one library is accepted by all.
- Lists take `{ limit?, cursor?: string | null }` and return
  `{ items, nextCursor: string | null }`. Cursors are opaque strings.

## 8. Workers and retries

- Worker steps return `{ status: "done" | "idle" | "retry" | "failed" | "lease_lost" }`.
- Each service takes `retry?: RetryPolicy` from `@makerkit/stack-kit`, with defaults
  stated in the README. A sender can mark a failure as permanent to skip retries.

## 9. Testing

- Every library exports `./testing` with `createTest<Lib>()`. It runs the real migrations on
  an in-process PGlite database (`@makerkit/stack-kit/testing`), so consumer unit tests
  need no Docker.
- A library split into several packages (Booking, Forms) ships these helpers as one
  `@makerkit/<lib>-testing` package instead, so the core and adapter packages carry no PGlite
  peer. Its README says so, and it takes the library's packages as peer dependencies so
  `instanceof` checks see one copy.
- Concurrency and isolation proofs run against real PostgreSQL in the library's own CI.
- Integration suites read one variable, `STACK_TEST_DATABASE_URL`. They create a uniquely
  named schema per run and drop it afterwards. Locally they skip with a hint when the variable
  is unset; in CI they fail when it is unset.

## 10. Packages

- `tools/package-policy.mjs` checks every published manifest for:
  - MIT license and public access on npm. The pack check verifies that pnpm includes the root LICENSE in each tarball.
  - `engines.node` equal to the root's
  - `repository.directory`
  - a `./package.json` export
  - `sideEffects: false`
  - an `api-report` script
  - no `require` or `module` export condition (the packages are ESM-only)
- `tools/check-pack.mjs` packs every published package and runs publint and Are the Types
  Wrong (ESM-only profile) on the tarballs. It then installs each tarball, with only its
  declared peers, into a consumer project of its own and compiles every `exports` subpath with
  skipLibCheck off, so a declaration that imports an undeclared package fails. A package whose
  declarations need a peer's types declares that `@types/` package as an optional peer. The
  consumer uses pnpm's isolated linker with hoisting off whatever the user or CI config says,
  and refuses to run under a directory with a `node_modules`. Packages built with
  `platform: "neutral"` compile without `@types/node`. A package with optional peers also
  compiles its root entry with only its required peers; exceptions live in
  `ROOT_OPTIONAL_PEERS` with the reason.
- `tools/check-readme-snippets.mjs` typechecks the TypeScript snippets in READMEs.
- Release-visible changes need a changeset. Include upgrade steps in the library documentation for breaking changes.
