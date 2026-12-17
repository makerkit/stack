import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createUsageMeter, type UsageMeterService } from "../../src/index.ts";
import { migrations, postgresUsageStore } from "../../src/postgres.ts";
import {
  barrier,
  databaseUrl,
  describeWithDatabase,
  SchemaJanitor,
  waitUntilBlocked,
} from "./environment.ts";

describeWithDatabase("usage ledger on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;
  let schema: string;
  let meter: UsageMeterService;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 4 });
    schema = janitor.name("meter_ledger");
    await migrate({ executor: fromPg(pool), migrations, schema });
    meter = createUsageMeter({ store: postgresUsageStore(fromPg(pool), { schema }) });
  });

  afterAll(async () => {
    await janitor.drop(fromPg(pool));
    await pool.end();
  });

  test("concurrent replay, late usage, corrections, exact sums and joined rollback", async () => {
    const usage = meter.forTenant("workspace/a");
    const start = new Date("2026-11-01T00:00:00Z");
    const end = new Date("2026-12-01T00:00:00Z");
    const event = { meter: "api", key: "source/1", quantity: 9007199254740993n, occurredAt: start };

    // Connection A inserts the key and holds its uncommitted row. Connection B records the same
    // key only once PostgreSQL reports it waiting on A's lock, so the two writes really overlap.
    // B must then see A's committed row and report a duplicate, not fail on the unique index.
    const holder = new pg.Client({ connectionString: databaseUrl });
    const contender = new pg.Client({
      connectionString: databaseUrl,
      application_name: `meter_contender_${schema}`,
    });
    await holder.connect();
    await contender.connect();
    try {
      const inserted = barrier();
      const release = barrier();
      const first = fromPg(holder).transaction(async (tx) => {
        const result = await meter.inTransaction(tx).forTenant("workspace/a").record(event);
        inserted.open();
        await release.promise;
        return result;
      });
      await inserted.promise;
      let secondSettled = false;
      const second = createUsageMeter({
        store: postgresUsageStore(fromPg(contender), { schema }),
      })
        .forTenant("workspace/a")
        .record(event)
        .finally(() => {
          secondSettled = true;
        });
      await waitUntilBlocked(fromPg(pool), `meter_contender_${schema}`, () => secondSettled);
      release.open();
      expect([(await first).status, (await second).status]).toEqual(["recorded", "duplicate"]);
    } finally {
      await holder.end();
      await contender.end();
    }
    await expect(usage.record({ ...event, quantity: 1n })).rejects.toMatchObject({
      code: "KEY_CONFLICT",
    });
    const late = { ...event, key: "late", quantity: 9n, occurredAt: new Date(end.getTime() - 1) };
    await expect(usage.record(late)).resolves.toEqual({ status: "recorded" });
    await expect(
      usage.record({ ...event, key: "next", quantity: 3n, occurredAt: end }),
    ).resolves.toEqual({ status: "recorded" });
    const correction = { ...event, key: "correction", quantity: -2n, adjustmentOf: event.key };
    await expect(usage.record(correction)).resolves.toEqual({ status: "recorded" });
    await expect(
      usage.record({ ...correction, key: "wrong-day", occurredAt: end }),
    ).resolves.toEqual({
      status: "occurred_at_mismatch",
    });
    await expect(meter.forTenant("workspace/b").record(correction)).resolves.toEqual({
      status: "original_missing",
    });

    // The constraints hold for raw SQL too.
    const ledger = `"${schema}".event`;
    const statement = `INSERT INTO ${ledger}
      (tenant_id, meter, idempotency_key, quantity, occurred_at, adjustment_of)
      VALUES ($1, $2, $3, -1, $4, $5)`;
    await expect(
      pool.query(statement, ["workspace/a", "api", "self", start, "self"]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(statement, ["workspace/a", "api", "chain", start, "correction"]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      pool.query(statement, ["workspace/a", "api", "wrong-day", end, event.key]),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      pool.query(`DELETE FROM ${ledger} WHERE idempotency_key = $1`, [event.key]),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      fromPg(pool).transaction(async (tx) => {
        await meter
          .inTransaction(tx)
          .forTenant("workspace/a")
          .record({ ...event, key: "rolled_back" });
        throw new Error("abort");
      }),
    ).rejects.toThrow("abort");

    await expect(usage.total({ meter: "api", from: start, to: end })).resolves.toEqual({
      quantity: 9007199254741000n,
      events: 3n,
    });
    await expect(
      meter.forTenant("workspace/b").total({ meter: "api", from: start, to: end }),
    ).resolves.toEqual({ quantity: 0n, events: 0n });
  });

  test.each([false, true])(
    "a concurrent original remains retryable (explicit time %s)",
    async (explicit) => {
      const db = fromPg(pool);
      const tenant = explicit ? "with-time" : "inherited";
      const occurredAt = "2026-11-01T12:00:00Z";
      const correction = {
        meter: "api",
        key: "fix",
        quantity: -1n,
        adjustmentOf: "source",
        ...(explicit ? { occurredAt } : {}),
      };
      // Hold the first statement's result while the other session commits the original.
      const inserted = barrier();
      const committed = barrier();
      const contender = createUsageMeter({
        store: postgresUsageStore(
          {
            async query<R>(sql: string, params: readonly unknown[]) {
              const result = await db.query<R>(sql, params);
              inserted.open();
              await committed.promise;
              return result;
            },
          },
          { schema },
        ),
      }).forTenant(tenant);
      const pending = await db
        .transaction(async (tx) => {
          await meter.inTransaction(tx).forTenant(tenant).record({
            meter: "api",
            key: "source",
            quantity: 5n,
            occurredAt,
          });
          const result = contender.record(correction);
          await Promise.race([inserted.promise, result]);
          return { result };
        })
        .finally(() => committed.open());
      expect(await pending.result).toEqual({ status: "original_missing" });
      const usage = meter.forTenant(tenant);
      expect(await usage.record(correction)).toEqual({ status: "recorded" });
      expect(await usage.record(correction)).toEqual({ status: "duplicate" });
    },
  );

  test("rollup sums match raw sums at UTC day boundaries in a non-UTC session", async () => {
    await fromPg(pool).transaction(async (executor) => {
      await executor.query("SET LOCAL TIME ZONE 'America/Los_Angeles'", []);
      const usage = meter.inTransaction(executor).forTenant("boundaries");
      for (const occurredAt of [
        "2026-10-31T23:59:59.998Z",
        "2026-10-31T23:59:59.999Z",
        "2026-11-01T00:00:00.001Z",
        "2026-11-01T09:30:00.000Z",
        "2026-11-02T07:30:00.000Z",
      ]) {
        await usage.record({
          meter: "api",
          key: `boundary/${occurredAt}`,
          quantity: 4n,
          occurredAt,
        });
      }
      for (const [from, to] of [
        ["2026-10-31T23:59:59.998Z", "2026-10-31T23:59:59.999Z"],
        ["2026-10-31T23:59:59.999Z", "2026-11-01T00:00:00.002Z"],
        ["2026-11-01T00:00:00.000Z", "2026-11-01T10:00:00.000Z"],
        ["2026-11-01T00:00:00.000Z", "2026-11-02T00:00:00.000Z"],
        ["2026-11-01T00:00:00.001Z", "2026-11-03T00:00:00.000Z"],
        ["2026-10-31T23:59:59.999Z", "2026-11-02T07:30:00.001Z"],
      ] as const) {
        const { rows } = await executor.query<{ quantity: string; events: string }>(
          `SELECT coalesce(sum(quantity), 0)::text AS quantity, count(*)::text AS events
             FROM "${schema}".event
            WHERE tenant_id = 'boundaries' AND meter = 'api'
              AND occurred_at >= $1 AND occurred_at < $2`,
          [from, to],
        );
        const total = await usage.total({ meter: "api", from, to });
        expect(total).toEqual({
          quantity: BigInt(rows[0]!.quantity),
          events: BigInt(rows[0]!.events),
        });
        const days = await usage.totals({ meter: "api", from, to, groupBy: "day" });
        expect(days.reduce((sum, entry) => sum + entry.quantity, 0n)).toBe(total.quantity);
        expect(days.every(({ day }) => day.endsWith("T00:00:00.000Z"))).toBe(true);
      }
      await expect(
        usage.totals({
          meter: "api",
          from: "2026-10-31T00:00:00Z",
          to: "2026-11-03T00:00:00Z",
          groupBy: "day",
        }),
      ).resolves.toEqual([
        { day: "2026-10-31T00:00:00.000Z", quantity: 8n, events: 2n },
        { day: "2026-11-01T00:00:00.000Z", quantity: 8n, events: 2n },
        { day: "2026-11-02T00:00:00.000Z", quantity: 4n, events: 1n },
      ]);
    });
  });
});
