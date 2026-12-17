import { describe, expect, it } from "vite-plus/test";
import { createCommand, resourceCommand, seedTenant } from "../conformance/fixtures.ts";
import { commitAckProxy } from "./commit-proxy.ts";
import { profileInstant, profileSettings, runBookingLoad, seedProfile } from "./profile.ts";
import { signal, waitUntil, withLoadRecoveryRuntime } from "./runtime.ts";
import type { LoadRecoveryTarget } from "./runtime.ts";

export type { LoadRecoveryTarget } from "./runtime.ts";

/** Real database pressure and transport failures; shared by PostgreSQL and Drizzle adapters. */
export function runLoadRecovery<Tx>(target: LoadRecoveryTarget<Tx>): void {
  describe(`${target.name} load and recovery (R1/R3/R5)`, () => {
    it("preserves booking invariants under a skewed workload with more callers than connections", async () => {
      await withLoadRecoveryRuntime(target, (runtime) => runBookingLoad(runtime, target.name), {
        connections: profileSettings().connections,
      });
    }, 120_000);

    it.each([false, true])(
      "queues behind a long transaction and recovers after rollback=%s",
      async (rollback) => {
        await withLoadRecoveryRuntime(target, async ({ adapter, admin, schema }) => {
          await seedTenant(adapter, "held");
          await seedTenant(adapter, "independent");
          const release = signal();
          let pid: number | undefined;
          const abort = new Error("owner rollback");
          const holder = adapter.transaction!(async (transaction) => {
            expect(
              await adapter.execute(createCommand("held", "first", { key: "first" }), {
                transaction,
              }),
            ).toMatchObject({ ok: true });
            const backend = await target.query(transaction, "SELECT pg_backend_pid() AS pid");
            pid = Number(backend.rows[0]!.pid);
            await release.promise;
            if (rollback) throw abort;
          });
          const holderOutcome = Promise.allSettled([holder]);
          let contenderOutcome: Promise<unknown> | undefined;
          try {
            await waitUntil(() => pid !== undefined);
            const contender = adapter.execute(createCommand("held", "second", { key: "second" }));
            contenderOutcome = Promise.allSettled([contender]);
            await waitUntil(async () => {
              const result = await admin.query(
                "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))) AS waiting",
                [pid],
              );
              return result.rows[0]?.waiting === true;
            });
            expect(await adapter.read.bookings.get({ tenantId: "held", id: "first" })).toBeNull();
            expect(await adapter.execute(createCommand("independent", "free"))).toMatchObject({
              ok: true,
            });
            release.resolve();
            const [holderResult] = await holderOutcome;
            if (rollback) expect(holderResult).toMatchObject({ status: "rejected", reason: abort });
            else expect(holderResult).toMatchObject({ status: "fulfilled" });
            expect(await contender).toMatchObject(
              rollback ? { ok: true } : { ok: false, reason: "conflict" },
            );
            const winner = rollback ? "second" : "first";
            const loser = rollback ? "first" : "second";
            expect(await adapter.read.bookings.get({ tenantId: "held", id: winner })).toMatchObject(
              { version: 1 },
            );
            expect(await adapter.read.bookings.get({ tenantId: "held", id: loser })).toBeNull();
            expect(
              (await adapter.read.events.list({ tenantId: "held", bookingId: loser })).events,
            ).toEqual([]);
            const claims = await admin.query(
              `SELECT key FROM "${schema}".idempotency_keys WHERE tenant_id = 'held'`,
            );
            expect(claims.rows).toEqual([{ key: winner }]);
          } finally {
            release.resolve();
            await holderOutcome;
            await contenderOutcome;
          }
        });
      },
    );

    it("fails a saturated pool checkout without running the callback, then recovers", async () => {
      await withLoadRecoveryRuntime(
        target,
        async ({ adapter, pool }) => {
          const borrowed = await pool.connect();
          // Apply the short timeout only after connection startup. The condition
          // under test is waiting for a busy pool, not opening a TCP connection.
          const connectTimeout = pool.options.connectionTimeoutMillis ?? 5_000;
          pool.options.connectionTimeoutMillis = 200;
          let callbacks = 0;
          try {
            const result = adapter.transaction!(async () => {
              callbacks++;
            });
            const outcome = Promise.allSettled([result]);
            await waitUntil(() => pool.waitingCount === 1);
            expect((await outcome)[0]).toMatchObject({
              status: "rejected",
              reason: { code: "ADAPTER_ERROR", retryable: false },
            });
            expect(callbacks).toBe(0);
          } finally {
            pool.options.connectionTimeoutMillis = connectTimeout;
            borrowed.release();
          }
          await adapter.transaction!(async (transaction) => {
            callbacks++;
            expect(
              await adapter.execute(resourceCommand("pool", "recovered"), { transaction }),
            ).toMatchObject({ ok: true });
          });
          expect(callbacks).toBe(1);
          expect(pool.waitingCount).toBe(0);
          expect(pool.idleCount).toBe(1);
        },
        { connections: 1 },
      );
    });

    it("bounds simultaneous serialization retries and commits each successful callback once", async () => {
      await withLoadRecoveryRuntime(target, async ({ adapter, admin, schema }) => {
        await admin.query(
          `CREATE TABLE "${schema}".retry_counter (id integer PRIMARY KEY, value integer NOT NULL)`,
        );
        await admin.query(`INSERT INTO "${schema}".retry_counter VALUES (1, 0)`);
        const attempts = [0, 0, 0, 0];
        let arrived = 0;
        const jobs = attempts.map((_, index) =>
          adapter.transaction!(async (transaction) => {
            attempts[index] = attempts[index]! + 1;
            await target.query(transaction, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
            await target.query(
              transaction,
              `SELECT value FROM "${schema}".retry_counter WHERE id = 1`,
            );
            if (attempts[index] === 1) {
              arrived++;
              await waitUntil(() => arrived === attempts.length);
            }
            expect(
              await adapter.execute(resourceCommand("retries", `worker-${index}`), { transaction }),
            ).toMatchObject({ ok: true });
            await target.query(
              transaction,
              `UPDATE "${schema}".retry_counter SET value = value + 1 WHERE id = 1`,
            );
          }),
        );
        const results = await Promise.allSettled(jobs);
        const successes = results.filter((result) => result.status === "fulfilled").length;
        expect(successes).toBeGreaterThan(0);
        expect(attempts.reduce((total, count) => total + count, 0)).toBeGreaterThan(
          attempts.length,
        );
        for (const [index, result] of results.entries()) {
          expect(attempts[index]).toBeLessThanOrEqual(3);
          const row = await adapter.read.resources.get({
            tenantId: "retries",
            id: `worker-${index}`,
          });
          if (result.status === "fulfilled") expect(row).toMatchObject({ version: 1 });
          else {
            expect(result.reason).toMatchObject({
              code: "CONCURRENCY_RETRY_EXHAUSTED",
              retryable: true,
            });
            expect(row).toBeNull();
          }
        }
        expect((await admin.query(`SELECT value FROM "${schema}".retry_counter`)).rows).toEqual([
          { value: successes },
        ]);
        expect(await adapter.execute(resourceCommand("retries", "recovered"))).toMatchObject({
          ok: true,
        });
      });
    });

    it.each(["cancel", "terminate"] as const)(
      "rolls back after PostgreSQL %s and replaces or reuses the session safely",
      async (mode) => {
        await withLoadRecoveryRuntime(
          target,
          async ({ adapter, admin, pool }) => {
            await seedTenant(adapter, "interrupted");
            let pid: number | undefined;
            let callbacks = 0;
            const command = createCommand("interrupted", "pending", { key: "interrupted" });
            const operation = adapter.transaction!(async (transaction) => {
              callbacks++;
              expect(await adapter.execute(command, { transaction })).toMatchObject({ ok: true });
              const backend = await target.query(transaction, "SELECT pg_backend_pid() AS pid");
              pid = Number(backend.rows[0]!.pid);
              await target.query(transaction, "SELECT pg_sleep(5)");
            });
            const outcome = Promise.allSettled([operation]);
            await waitUntil(() => pid !== undefined);
            await waitUntil(async () => {
              const active = await admin.query(
                "SELECT wait_event FROM pg_stat_activity WHERE pid = $1",
                [pid],
              );
              return active.rows[0]?.wait_event === "PgSleep";
            });
            const termination = mode === "cancel" ? "pg_cancel_backend" : "pg_terminate_backend";
            expect((await admin.query(`SELECT ${termination}($1) AS stopped`, [pid])).rows).toEqual(
              [{ stopped: true }],
            );
            expect((await outcome)[0]).toMatchObject({
              status: "rejected",
              reason: { code: "ADAPTER_ERROR", retryable: false },
            });
            expect(callbacks).toBe(1);
            expect(
              await adapter.read.bookings.get({ tenantId: "interrupted", id: "pending" }),
            ).toBeNull();
            expect(
              (await adapter.read.events.list({ tenantId: "interrupted", bookingId: "pending" }))
                .events,
            ).toEqual([]);
            expect(
              await adapter.read.idempotency.find({
                tenantId: "interrupted",
                scope: "create",
                key: "interrupted",
              }),
            ).toBeNull();
            expect(await adapter.execute(command)).toMatchObject({ ok: true, replayed: false });
            expect(
              (await adapter.read.events.list({ tenantId: "interrupted", bookingId: "pending" }))
                .events,
            ).toHaveLength(1);
            expect(pool.waitingCount).toBe(0);
          },
          { connections: 1 },
        );
      },
    );

    it("does not retry a lost COMMIT reply; replaying the key recovers exactly one durable booking", async () => {
      const proxy = await commitAckProxy();
      try {
        await withLoadRecoveryRuntime(
          target,
          async ({ adapter, admin, schema }) => {
            const { client, bookingTypeId } = await seedProfile(adapter, "commit-recovery");
            const request = {
              bookingTypeId,
              startsAt: profileInstant(0),
              idempotencyKey: "lost-commit",
            };
            let callbacks = 0;
            let bookingId: string | undefined;
            const outcome = await Promise.allSettled([
              adapter.transaction!(async (transaction) => {
                callbacks++;
                bookingId = (await client.bookings.create(request, { transaction })).id;
                proxy.arm();
              }),
            ]);
            expect(outcome[0]).toMatchObject({
              status: "rejected",
              reason: { code: "ADAPTER_ERROR", retryable: false },
            });
            expect(callbacks).toBe(1);
            expect(proxy.dropped()).toBe(1);
            expect((await admin.query(`SELECT id FROM "${schema}".bookings`)).rows).toEqual([
              { id: bookingId },
            ]);
            const replayed = await client.bookings.create(request);
            expect(replayed).toMatchObject({ id: bookingId, version: 1 });
            expect((await client.bookings.history({ id: replayed.id })).events).toHaveLength(1);
            const counts = await admin.query(`SELECT
            (SELECT count(*)::int FROM "${schema}".bookings) AS bookings,
            (SELECT count(*)::int FROM "${schema}".allocations) AS allocations,
            (SELECT count(*)::int FROM "${schema}".idempotency_keys) AS claims`);
            expect(counts.rows).toEqual([{ bookings: 1, allocations: 1, claims: 1 }]);
          },
          { connections: 1, poolUrl: (url) => proxy.poolUrl(url) },
        );
      } finally {
        await proxy.close();
      }
    });
  });
}
