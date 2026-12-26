import { createBooking } from "@makerkit/booking";
import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vite-plus/test";
import { drizzleAdapter } from "../src/index.ts";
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
} from "./fixtures/drivers.ts";

async function withDriver(run: (database: ReturnType<typeof drizzle>) => Promise<void>) {
  const client = new PGlite({ extensions: { btree_gist } });

  try {
    await migrate({ executor: fromPGlite(client), migrations, schema: driverSchema });
    const database = drizzle(client);
    await seedDriver(database);
    await run(database);
  } finally {
    await client.close();
  }
}

// ADR-0016/0020, R3/R5/R6. PGlite serializes work: sequential evidence only, never races.
describe("US011 PGlite under Drizzle", () => {
  it("loads btree_gist and preserves JSON, milliseconds, tenants and nullable-row policy", async () => {
    await withDriver(async (database) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      expect(await adapter.checkSchema()).toEqual({ version: 2 });
      expect(await adapter.execute(driverBooking("booking"))).toMatchObject({ ok: true });
      const identity = { tenantId: "driver-tenant", id: "booking" };

      expect(await adapter.read.bookings.get(identity)).toMatchObject({
        startsAt: driverStart,
        endsAt: driverEnd,
        metadata: driverMetadata,
        cancellation: null,
        attendees: [{ timeZone: null, externalId: null, metadata: driverMetadata }],
      });
      expect(await adapter.read.bookings.get({ ...identity, tenantId: "other" })).toBeNull();
      expect(
        await adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }),
      ).toMatchObject({ defaultScheduleId: null, archivedAt: null });

      // Legacy nullable contact data must fail decoding rather than invent an email.
      await database.execute(sql`UPDATE us011_drivers.attendees SET email = NULL`);
      await expect(adapter.read.bookings.get(identity)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "row_decode_failed" },
      });
    });
  }, 30_000);

  it("keeps the next host when staff record an ended visit inside a Drizzle transaction", async () => {
    await withDriver(async (database) => {
      const clock = { now: () => new Date("2030-06-10T09:00:00Z") };
      const adapter = drizzleAdapter(database, { schema: driverSchema, clock });
      const client = createBooking({ adapter, clock }).forTenant("team");
      const schedule = await client.schedules.create({ name: "Hours", timeZone: "UTC", rules: [] });
      const hosts = ["a", "b"] as const;
      for (const id of hosts) await client.resources.create({ id, kind: "person", name: id });
      const type = await client.bookingTypes.create({
        name: "Visit",
        durationMinutes: 30,
        assignmentStrategy: "round-robin",
        assignments: [
          { resourceId: hosts[0], scheduleId: schedule.id },
          { resourceId: hosts[1], scheduleId: schedule.id },
        ],
      });
      const input = { bookingTypeId: type.id, startsAt: "2030-06-10T08:30:00Z", resourceId: "a" };
      await database.transaction(async (transaction) => {
        await client
          .staff()
          .bookings.create(input, { transaction, placement: "manual", allowEnded: true });
      });
      const next = await client
        .staff()
        .bookings.create(
          { bookingTypeId: type.id, startsAt: "2030-06-10T10:00:00Z" },
          { placement: "manual" },
        );
      expect(next.allocations[0]?.resourceId).toBe("a");
    });
  }, 30_000);

  it("C39/D7: recovers joined overlaps while retaining caller writes", async () => {
    await withDriver(async (database) => {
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
        expect((await transaction.execute(driverCounts)).rows).toEqual(expectedDriverCounts(1, 1));
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('after')`);
      });
      expect((await database.execute(driverCounts)).rows).toEqual(expectedDriverCounts(1, 2));
    });
  }, 30_000);

  it("recovers a wrapped late failure without leaving command-local rows", async () => {
    await withDriver(async (database) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      await installLateDriverFailure(database);

      await database.transaction(async (transaction) => {
        await transaction.execute(
          sql`INSERT INTO us011_drivers.application_rows VALUES ('before')`,
        );
        await expect(adapter.execute(driverBooking("late"), { transaction })).rejects.toMatchObject(
          {
            code: "ADAPTER_ERROR",
            details: { reason: "driver_error" },
          },
        );
        expect((await transaction.execute(driverCounts)).rows).toEqual(expectedDriverCounts(0, 1));
        await transaction.execute(sql`INSERT INTO us011_drivers.application_rows VALUES ('after')`);
      });
      expect((await database.execute(driverCounts)).rows).toEqual(expectedDriverCounts(0, 2));
    });
  }, 30_000);

  it("rolls back joined booking and application writes together", async () => {
    await withDriver(async (database) => {
      const adapter = drizzleAdapter(database, { schema: driverSchema });
      const failure = new Error("Abort application transaction");
      await expect(
        database.transaction(async (transaction) => {
          await transaction.execute(
            sql`INSERT INTO us011_drivers.application_rows VALUES ('rollback')`,
          );
          expect(await adapter.execute(driverBooking("rollback"), { transaction })).toMatchObject({
            ok: true,
          });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect((await database.execute(driverCounts)).rows).toEqual(expectedDriverCounts(0, 0));
    });
  }, 30_000);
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
    expect(Array.isArray(rows) ? rows : rows.rows).toHaveLength(1);
  });
}, 30_000);
