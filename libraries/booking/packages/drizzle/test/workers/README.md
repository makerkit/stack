# US012: request-local Drizzle adapters in Workers

This standalone harness bundles the built public adapter and schema entries into
Wrangler's local workerd runtime with `nodejs_compat` and a Hyperdrive binding.
The Worker uses `drizzle(...)` over postgres.js (`prepare: false`, `max: 1`) and
constructs `drizzleAdapter(() => database)` inside each request. Connections close
before the request completes; no database or adapter is stored at module scope.

After building workspace dependencies (`pnpm build` at the repository root), run
from `libraries/booking/packages/drizzle`:

```sh
pnpm exec vp pack
pnpm exec vpx test/workers/run-smoke.ts
```

The separate `test:workers` task (`pnpm exec vp run test:workers`) runs the same script, depends on the PostgreSQL
and Drizzle builds, and disables caching. CI runs it alongside the PostgreSQL
Workers smoke with PostgreSQL 18. Without `STACK_TEST_DATABASE_URL`, the script
prints an explicit skip and performs no database assertions locally; when `CI` is
set it fails instead. Set the variable to
a disposable real PostgreSQL database whose role can install `btree_gist` and
create schemas, tables, triggers and functions. The Node runner installs shipped
migrations in a unique schema and drops that schema in `finally`. Its `pg` client
and migration imports never enter the Worker bundle. No credentials are required
for Cloudflare: the runner overrides the local Hyperdrive connection string.

Two sequential requests each check construction performs no getter calls, and
schema checking, a root command and a root read each resolve the getter once.
Native joined reads and commands must never resolve the getter. Each request
creates a booking, recovers from C39/D7 overlap and injected late-event failures
through savepoints, and commits an application row and a subsequent update.
A separate native transaction rolls back both a successful booking and an
application insert. The Node observer independently checks one committed booking,
allocation, event and application row per tenant. These are ADR-0016/0020,
R1/R3/R5/R6 and EC014 checks, without concurrency or hosted pooling claims.

The built-import traversal checks both Drizzle entries, the delegated
PostgreSQL entry and the `@makerkit/stack-kit` entries they import. It rejects
Node builtins and CLI entries, and allows only a fixed list of external packages,
which does not include `pg`. postgres.js itself uses Workers' Node compatibility APIs.
For the database-free import/runtime probe:

```sh
pnpm exec vpx test/workers/run-smoke.ts --imports-only
```

Runner failures print only a bounded error code; Worker failures print only a
BookingError code or `WORKERS_SMOKE_FAILED`. SQL, parameters, causes, credentials
and assertion values are never printed by harness failure handlers.

## What this does not verify

- Hosted Hyperdrive. A local pass establishes workerd with a local binding only.
- Concurrency. Race behaviour is covered by the PostgreSQL integration tests.
- The runner first checks that it can bind a loopback port and fails at once in a
  sandbox that denies it, because Wrangler would otherwise wait indefinitely.
