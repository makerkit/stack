# @makerkit/booking-testing

The adapter **conformance suite** for `@makerkit/booking`, plus the PostgreSQL integration helpers
Stack uses for its own adapters.

The suite registers tests with the host runner, so `vite-plus` is a peer dependency, as is
`@makerkit/booking`: the suite and the adapter under test must share one copy, so that their
`BookingError` checks agree. The root entry
does not load `pg`; `@makerkit/booking-testing/integration` (database-per-worker helpers,
`withDeadlockingCompetitor` and `runLoadRecovery`) needs `pg` installed.

To test an application rather than an adapter, use `createTestBooking()` from
`@makerkit/booking-postgres/testing` instead.

## Registering an adapter

Call `runConformance` at the top level of a test file. It registers one test per case under a
`conformance: <name>` block, and the Vite+ test runner executes them.

```ts
import { memoryAdapter } from "@makerkit/booking/memory";
import { runConformance } from "@makerkit/booking-testing";

runConformance(
  async () => {
    // Return an adapter over isolated state (a new memory instance, or a new schema).
    return { adapter: memoryAdapter(), dispose: async () => {} };
  },
  { name: "my adapter", concurrency: { connections: 32 } },
);
```

`makeAdapter` is called once per case, and `dispose` runs when the case ends. The suite never
imports an adapter package: adapters register themselves from their own test files (`booking`
itself may not depend on this package, so memory runs from `packages/testing/test`).

| Option        | Meaning                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `name`        | Shown in test titles.                                                                                                                |
| `concurrency` | `false` skips race suites by name (PGlite). Otherwise `{ connections }`, the connections available; fewer than the contenders fails. |
| `rounds`      | Race and property rounds. When omitted, `BOOKING_CONFORMANCE_ROUNDS` applies, then 200 in CI and 20 locally.                         |

Capabilities are read from the adapter. Cases that need `joinTransaction` or `transaction(fn)` skip
when it lacks them. Cases for `recurringBookings`, `bookingLimits`, `bookingLimitTimeZones`,
`capacity` and `roundRobin` return early and report as passed when the adapter does not declare the
capability, so a passing run says nothing about a feature the adapter leaves undeclared.

The faulty-adapter self-test (`test/mutants.test.ts`) must keep failing the named cases for each
deliberately broken adapter.

### A database adapter

A database target gives each case its own schema. The `integration` entry supplies a private
database per test worker. Add it to the test project as
`globalSetup: ["@makerkit/booking-testing/integration"]` and set `STACK_TEST_DATABASE_URL` to a
disposable PostgreSQL server. `installSchema` and `myAdapter` stand for the adapter package's own
migration and factory.

<!-- snippet:preamble -->

```ts
import type { BookingAdapter } from "@makerkit/booking/adapter";
import type { Client, Pool as PgPool } from "pg";

declare function installSchema(client: Client, schema: string): Promise<void>;
declare function myAdapter(pool: PgPool, options: { schema: string }): BookingAdapter<never>;
```

```ts
import { runConformance } from "@makerkit/booking-testing";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import { inject } from "vite-plus/test";

const CONNECTIONS = 32;
let counter = 0;

runConformance(
  async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = `conformance_${process.pid}_${counter++}`;

    await withClient(url, (client) => installSchema(client, schema));
    const pool = new Pool({ connectionString: url, max: CONNECTIONS });

    return {
      adapter: myAdapter(pool, { schema }),
      async dispose() {
        await pool.end();
        await withClient(url, (client) => client.query(`DROP SCHEMA "${schema}" CASCADE`));
      },
    };
  },
  { name: "my adapter (node-postgres)", concurrency: { connections: CONNECTIONS } },
);
```

The race suites start 20 contenders at once, so give the pool at least that many connections.

## What is covered

| Suite               | Cases                                                                                                                                                                                        |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commands`          | Nine of the ten command types, failure results, unknown command, atomicity (R3)                                                                                                              |
| `schedules`         | Override removal inside an owned transaction (R3)                                                                                                                                            |
| `lifecycle`         | C37/D5, C39/D7, buffers, N6, N7, reactivation (R1, R2), fixed resource sets; recurring series, booking limits and their time zones, capacity and round-robin when the capability is declared |
| `idempotency`       | Replay, mismatch, scoping, expiry, inclusive purge (R4)                                                                                                                                      |
| `tenancy`           | Every read, same IDs, cross-tenant commands, purge scope (R5)                                                                                                                                |
| `precision`         | `.001Z`/`.999Z`, years 0001 and 9999, storage-stamped instants, offset input (R6)                                                                                                            |
| `transactions`      | Joined savepoint, owned rollback, isolation, expired handle                                                                                                                                  |
| `races`             | N5 with 20 contenders, reschedule race, tenant race, sanitized losers                                                                                                                        |
| `idempotency-races` | Same-key twins, opposite-order multi-resource creates, reactivation pile-up                                                                                                                  |
| `properties`        | P20 model-based, P21 differential vs memory, P22 concurrent batches, P23 idempotency                                                                                                         |

The tenth command, `booking.createRoundRobin`, runs through the service in the round-robin lifecycle case.

Race tests release all contenders from one barrier and assert they overlapped; one winner, the rest
`conflict`, and no thrown driver error.

## Reproducing a failure

Property failures print fast-check's seed and shrunk counterexample. Re-run with
`FC_SEED=<seed> FC_NUM_RUNS=<n>`. Race failures name the round and the outcome tally.

## Real contention and isolation levels (adapter-specific)

The generic suite cannot choose an isolation level or hold locks, so two PostgreSQL-specific tests cover that:

- `packages/postgres/test/integration/conformance-caller-transactions.test.ts`: a race of caller-owned
  transactions at READ COMMITTED, REPEATABLE READ and SERIALIZABLE.
- `packages/postgres/test/integration/real-contention.test.ts` and the Drizzle twin: a second session
  deadlocks with the owned transaction on every attempt (`withDeadlockingCompetitor`), so PostgreSQL
  itself aborts it three times and the adapter throws `CONCURRENCY_RETRY_EXHAUSTED`. No mocks.

`transaction_rolled_back` through Drizzle on node-postgres is covered by
`packages/drizzle/test/integration/review3-ownership.test.ts`.

`runLoadRecovery` registers the load and recovery cases described in
[LOAD_RECOVERY.md](./LOAD_RECOVERY.md).

## Known limits

- The suite has no generic cases for the `holds`, `approvals` and `bookingTransfers` capabilities.
  The built-in adapters cover them in their own tests.
- Differentials compare each target with the memory reference, so postgres.js versus node-postgres
  and Drizzle versus postgres hold by transitivity.
- The idempotency-expiry case waits about 2.6s on the real clock, because an already-expired claim
  is rejected up front.
