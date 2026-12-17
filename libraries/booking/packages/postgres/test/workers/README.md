# US021: local Workers smoke test

This standalone test uses Wrangler's real local workerd runtime, `nodejs_compat`,
and a local Hyperdrive binding. The Worker imports `@makerkit/booking-postgres`
through the built public package entry. `worker.ts` builds its executor with
`fromPostgresJs` from `@makerkit/stack-kit/sql/postgres-js` over a postgres.js
client (`prepare: false`, `max: 1`) that is opened and closed within each request.

From the repository root, after the workspace dependencies have been built
(`pnpm build`):

```sh
cd libraries/booking/packages/postgres
pnpm exec vp pack
STACK_TEST_DATABASE_URL='postgres://user:password@127.0.0.1:5432/booking_test' \
  pnpm exec vpx test/workers/run-smoke.ts
```

The separate task is `pnpm exec vp run test:workers` from the same directory; it
depends on the package's build task and is never cached. CI runs it with
PostgreSQL 18.
With `STACK_TEST_DATABASE_URL` unset, the script prints `SKIP test:workers`
with the reason and exits successfully. It does not claim any assertions passed.
When `CI` is set it fails instead.

The URL must point to a disposable **real PostgreSQL** database. Its role must
have permission to install `btree_gist`, create a schema and functions, and run
the shipped migrations. The runner creates a unique schema, installs
`0001_init.sql`, and removes the schema in `finally`. Existing application schemas
are untouched. No Cloudflare credentials or hosted Hyperdrive ID are required.
The URL overrides the binding using
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` for this run only.

Each of two separate requests creates a new tenant and client. It creates a
booking, rejects an overlapping booking, and catches a deliberately late SQL
failure after booking/allocation writes. Joined savepoints must preserve caller
writes and permit further reads and writes before commit. An independent Node-side
connection then checks that exactly one booking, allocation and event committed,
alongside the caller's resource update. This covers ADR-0003/0015/0016/0020,
R1/R3/R5/R6, and the C39/D7 overlap behavior; it makes no race-test claim.

For a database-free import check in workerd:

```sh
pnpm exec vpx test/workers/run-smoke.ts --imports-only
```

The runner also traverses the built adapter's import graph, including the
`@makerkit/stack-kit` entries it imports. It rejects Node builtins and CLI entries,
and permits only the booking, stack-kit and Kysely external dependencies, so `pg`
is refused. The postgres.js driver itself uses
Workers-supported `node:*` compatibility APIs; this is why `nodejs_compat` is
enabled. No `pg` pool or client is constructed in the Worker or at module scope.
The Node-only migrator and fixture connection remain in the runner.

## What this does not verify

- Hosted Hyperdrive. A local pass establishes workerd with a local binding only.
- Concurrency. Race behaviour is covered by the PostgreSQL integration tests.
- The runner first checks that it can bind a loopback port and fails at once in a
  sandbox that denies it, because Wrangler would otherwise wait indefinitely.
