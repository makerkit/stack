import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { withPool } from "../helpers/pool.ts";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { DrizzleQueryError, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { drizzle as nodeDrizzle } from "drizzle-orm/node-postgres";
import postgres from "postgres";
import { describe, expect, inject, it } from "vite-plus/test";
import { drizzleAdapter } from "../../src/index.ts";
import {
  driverBooking,
  driverCounts,
  driverEnd,
  driverMetadata,
  driverSchema,
  driverStart,
  expectedDriverCounts,
  installLateDriverFailure,
  seedDriver,
} from "../fixtures/drivers.ts";

async function withDriver(
  run: (database: ReturnType<typeof drizzle>, url: string) => Promise<void>,
) {
  const url = await getWorkerDatabaseUrl(inject);

  await withClient(url, async (migrationClient) => {
    await migrate({ executor: fromPg(migrationClient), migrations, schema: driverSchema });
    const client = postgres(url, { max: 1 });

    try {
      const database = drizzle(client);
      await seedDriver(database);
      await run(database, url);
    } finally {
      await client.end();
      await migrationClient.query(`DROP SCHEMA ${driverSchema} CASCADE`);
    }
  });
}

async function expectObserverCounts(url: string, commands: number, application: number) {
  await withPool(url, async (pool) => {
    expect(await nodeDrizzle(pool).execute(driverCounts)).toMatchObject({
      rows: expectedDriverCounts(commands, application),
    });
  });
}

// ADR-0016/0020, R3/R5/R6; real PostgreSQL 14/16/18 via the existing integration CI matrix.
describe("US011 postgres.js under Drizzle", () => {
  it("normalizes row arrays and preserves JSON, exact instants, tenant scoping and nulls", async () => {
    await withDriver(async (database) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      expect(await adapter.checkSchema()).toEqual({ version: 2 });
      const empty = await database.execute(sql`SELECT 1 WHERE false`);
      expect(Array.isArray(empty)).toBe(true);
      expect(empty).toHaveLength(0);
      expect(await adapter.execute(driverBooking("booking"))).toMatchObject({ ok: true });
      const identity = { tenantId: "driver-tenant", id: "booking" };

      expect(await adapter.read.bookings.get(identity)).toMatchObject({
        startsAt: driverStart,
        endsAt: driverEnd,
        createdAt: driverStart,
        updatedAt: driverStart,
        metadata: driverMetadata,
        cancellation: null,
        attendees: [{ timeZone: null, externalId: null, metadata: driverMetadata }],
      });
      expect(
        await adapter.read.events.list({ tenantId: "driver-tenant", bookingId: "booking" }),
      ).toMatchObject({ events: [{ at: driverStart, payload: driverMetadata }] });
      expect(await adapter.read.bookings.get({ ...identity, tenantId: "other" })).toBeNull();
      expect(
        await adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }),
      ).toMatchObject({ archivedAt: null, defaultScheduleId: null });
      expect(await database.execute(driverCounts)).toEqual(expectedDriverCounts(1, 0));

      await database.execute(sql`UPDATE us011_drivers.attendees SET email = NULL`);
      await expect(adapter.read.bookings.get(identity)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "row_decode_failed" },
      });
    });
  });

  it("C39/D7: recovers joined conflicts through native savepoints and commits caller writes", async () => {
    await withDriver(async (database, url) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      await database.transaction(async (transaction) => {
        await transaction.execute(
          sql`INSERT INTO us011_drivers.application_rows VALUES ('before')`,
        );
        expect(await adapter.execute(driverBooking("winner"), { transaction })).toMatchObject({
          ok: true,
        });
        expect(await adapter.execute(driverBooking("overlap"), { transaction })).toEqual({
          ok: false,
          reason: "conflict",
        });
        expect(await transaction.execute(driverCounts)).toEqual(expectedDriverCounts(1, 1));
        expect(
          await adapter.read.bookings.get(
            { tenantId: "driver-tenant", id: "overlap" },
            { transaction },
          ),
        ).toBeNull();
        await expectObserverCounts(url, 0, 0);
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('after')`);
      });
      await expectObserverCounts(url, 1, 2);
    });
  });

  it("unwraps late command failures and leaves the caller transaction usable", async () => {
    await withDriver(async (database, url) => {
      await installLateDriverFailure(database);
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      await database.transaction(async (transaction) => {
        await transaction.execute(
          sql`INSERT INTO us011_drivers.application_rows VALUES ('before')`,
        );
        const failed = adapter.execute(driverBooking("late"), { transaction });
        await expect(failed).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "driver_error" },
        });
        await expect(failed).rejects.not.toHaveProperty("query");
        await expect(failed).rejects.not.toHaveProperty("cause");
        expect(await transaction.execute(driverCounts)).toEqual(expectedDriverCounts(0, 1));
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('after')`);
      });
      await expectObserverCounts(url, 0, 2);
    });
  });

  it("observes postgres.js wrapped diagnostics and recovers a native nested transaction", async () => {
    await withDriver(async (database) => {
      await database.transaction(async (transaction) => {
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('same')`);
        const failed = transaction.transaction(async (nested) => {
          await nested.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('same')`);
        });
        await expect(failed).rejects.toBeInstanceOf(DrizzleQueryError);
        await expect(failed).rejects.toMatchObject({ cause: { code: "23505" } });
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('after')`);
      });
      expect(await database.execute(driverCounts)).toEqual(expectedDriverCounts(0, 2));
    });
  });

  it("preserves composition array returns, independent visibility and commit/rollback", async () => {
    await withDriver(async (database, url) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });

      const failure = new Error("Abort composed writes");
      await expect(
        adapter.transaction!(async (transaction) => {
          await transaction.execute(
            sql`INSERT INTO us011_drivers.application_rows VALUES ('rollback')`,
          );
          expect(await adapter.execute(driverBooking("rollback"), { transaction })).toMatchObject({
            ok: true,
          });
          await transaction.execute(sql`UPDATE us011_drivers.resources SET name = 'rolled back'`);
          throw failure;
        }),
      ).rejects.toBe(failure);
      await expectObserverCounts(url, 0, 0);
      expect(
        await adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }),
      ).toMatchObject({ name: "Host" });

      const result = await adapter.transaction!(async (transaction) => {
        await transaction.execute(
          sql`INSERT INTO us011_drivers.application_rows VALUES ('commit')`,
        );
        expect(await adapter.execute(driverBooking("commit"), { transaction })).toMatchObject({
          ok: true,
        });
        await expectObserverCounts(url, 0, 0);
        return ["preserved", "array"];
      });
      expect(result).toEqual(["preserved", "array"]);
      await expectObserverCounts(url, 1, 1);
    });
  });

  it("rejects a composition after a caught read failure and persists none of its writes", async () => {
    await withDriver(async (database, url) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      let attempts = 0;
      const result = adapter.transaction!(async (transaction) => {
        attempts += 1;
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('abort')`);
        expect(await adapter.execute(driverBooking("abort"), { transaction })).toMatchObject({
          ok: true,
        });
        // A failed adapter read poisons the session even when the callback catches it.
        await transaction.execute(
          sql`ALTER TABLE us011_drivers.resources RENAME TO hidden_resources`,
        );
        await expect(
          adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }, { transaction }),
        ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
        return ["must not commit"];
      });
      await expect(result).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      expect(attempts).toBe(1);
      await expectObserverCounts(url, 0, 0);
      expect(
        await adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }),
      ).toMatchObject({ name: "Host" });
    });
  });
});

// Original regression: builders bypass native execute, including when their error is caught.
it("observes caught builder aborts and expires prepared queries on this driver", async () => {
  await withDriver(async (database) => {
    const adapter = drizzleAdapter(database, { schema: driverSchema });
    await database.execute(sql`CREATE FUNCTION us011_drivers.abort_query() RETURNS integer
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$`);
    let attempts = 0;
    let executePrevious!: () => Promise<unknown>;
    await adapter.transaction!(async (tx) => {
      attempts++;
      if (attempts === 1) {
        const prepared = tx
          .select({ value: sql<number>`1` })
          .from(sql`(select 1) as seed`)
          .prepare("expired_query");
        executePrevious = () => prepared.execute();
        await tx
          .select({ value: sql<number>`us011_drivers.abort_query()` })
          .from(sql`(select 1) as seed`)
          .catch(() => {});
      } else {
        await expect(executePrevious()).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_transaction" },
        });
        await tx.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('retry')`);
      }
    });
    expect(attempts).toBe(2);
    await expect(executePrevious()).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const rows = await database.execute(sql`SELECT * FROM us011_drivers.application_rows`);
    expect(rows).toHaveLength(1);
  });
}, 30_000);
