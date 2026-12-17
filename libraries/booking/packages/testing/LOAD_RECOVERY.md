**Real PostgreSQL load and recovery checks**

The PostgreSQL and Drizzle integration suites run the same eight cases against disposable worker databases. These tests supplement the existing independent-connection race and deadlock suites. They exercise bounded local pressure and specific failure modes; they do not certify a deployment's capacity or simulate a database cluster failover.

| Case                        | Evidence required                                                                                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Skewed booking workload     | Eight competing requests per hot-resource slot plus two independent tenant requests; exact winner/conflict counts; no overlapping blocking allocations, duplicate history, or orphan claims.                             |
| Long transaction commits    | A contender demonstrably waits on the holder's PostgreSQL lock; unrelated tenant work succeeds; the contender loses after commit.                                                                                        |
| Long transaction rolls back | The same observed lock wait ends with the contender winning; the abandoned booking, event and claim are absent.                                                                                                          |
| Pool exhaustion             | All connections are borrowed, a queued checkout times out before its callback runs, and a later transaction succeeds after release.                                                                                      |
| Serialization retry burst   | Four independent serializable transactions read the same counter before a barrier releases them; retries stay bounded and successful callbacks commit exactly one increment each.                                        |
| Query cancellation          | `pg_cancel_backend` interrupts a known test session during `PgSleep`; all earlier transaction writes roll back and the pool remains usable.                                                                              |
| Connection termination      | `pg_terminate_backend` terminates a known test session during `PgSleep`; the failed session cannot leave partial writes and a subsequent booking succeeds.                                                               |
| Lost COMMIT reply           | A local TCP proxy drops the server's actual `COMMIT` acknowledgement. The adapter returns a non-retryable error without replaying the callback. Repeating the request's idempotency key returns the one durable booking. |

The profile performs availability checks and booking creation through the public service API. It then reschedules and cancels up to twelve winners and replays their original create keys, checking current-state replay and three history events. It reports request latency p50/p95/p99, completion rate, pool queue depth, and expected conflicts. Latency covers each availability-check/create pair, including waiting; setup, verification and the later lifecycle phase are excluded. These are measurements, not flaky wall-clock pass thresholds.

Start the disposable development PostgreSQL service and export `STACK_TEST_DATABASE_URL` as for the other integration tests. The harness creates `booking_test_*` databases, installs booking in a test schema, and removes them on teardown. It needs the same local administrative permissions as the integration suite, plus permission to cancel/terminate its own test backends. The COMMIT proxy requires a local TCP listener and plaintext test PostgreSQL. Use a dedicated test database server.

From the repository root, build once:

```sh
vp run -r build
```

Then run from each adapter directory:

```sh
cd packages/postgres
vp test run --project integration test/integration/load-recovery.test.ts --silent=false --reporter=verbose
```

```sh
cd packages/drizzle
vp test run --project integration test/integration/load-recovery.test.ts --silent=false --reporter=verbose
```

Both files are included in `test:integration`, so the existing PostgreSQL 14/16/18 CI matrix runs them automatically. The new schedule-removal conformance case also runs across memory and the supported SQL adapters.

The load profile is deterministic and configurable. These variables affect only the workload case; recovery cases keep their deliberately chosen connection counts:

| Variable                   | Default | Maximum | Meaning                                                                               |
| -------------------------- | ------: | ------: | ------------------------------------------------------------------------------------- |
| `BOOKING_LOAD_GROUPS`      |      20 |   1,000 | Ten booking requests per group: eight for the hot resource, one for each cold tenant. |
| `BOOKING_LOAD_CONCURRENCY` |      16 |     128 | Number of concurrent service callers.                                                 |
| `BOOKING_LOAD_POOL_SIZE`   |       4 |      32 | Maximum database sessions available to those callers.                                 |

For example, in an adapter directory:

```sh
BOOKING_LOAD_GROUPS=200 BOOKING_LOAD_CONCURRENCY=32 BOOKING_LOAD_POOL_SIZE=4 \
  vp test run --project integration test/integration/load-recovery.test.ts --silent=false --reporter=verbose
```

Expect 600 successful creates and 1,400 conflicts from this 2,000-request workload. Request keys and dates are fixed; generated database IDs do not affect expected outcomes. The service clock is fixed in 2099 so database-time idempotency expiry remains in the future.

Backend interruption tests and controlled acknowledgement loss are narrower than a process crash, disk failure or replicated-primary failover. Validate those separately on the actual deployment topology before setting an availability or throughput commitment.
