import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { createBooking, type AnyBookingClient } from "@makerkit/booking";
import { drizzleAdapter as bundledAdapter } from "@makerkit/booking-drizzle";
import { withPool } from "../helpers/pool.ts";
import type { BookingCommand } from "@makerkit/booking/adapter";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { drizzle } from "drizzle-orm/node-postgres";
import { describe, expect, inject, it, vi } from "vite-plus/test";
import { drizzleAdapter } from "../../src/index.ts";
import { createBookingSchema } from "../../src/schema.ts";

const instant = "2026-11-01T05:30:00.123Z";
const command: BookingCommand = {
  type: "resource.upsert",
  tenantId: "us008-tenant",
  resource: {
    tenantId: "us008-tenant",
    id: "host",
    kind: "person",
    name: "US008 host",
    defaultScheduleId: null,
    metadata: { label: "東京 $1" },
    archivedAt: null,
    createdAt: instant,
    updatedAt: instant,
  },
};

async function createVisit(service: AnyBookingClient) {
  const resource = await service.resources.create({ name: "Host", kind: "person" });
  await service.schedules.create({
    name: "Hours",
    timeZone: "UTC",
    resourceId: resource.id,
    isDefault: true,
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  return service.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: resource.id }],
  });
}

// ADR-0016/0020, R3/R5/R6; original fixtures.
describe("US008 public factory with PostgreSQL", () => {
  it.each(["booking", "US008_Mixed_Booking"])(
    "delegates schema checks and transaction visibility: %s",
    async (schema) => {
      const url = await getWorkerDatabaseUrl(inject);

      await withPool(url, async (pool, client) => {
        await migrate({ executor: fromPg(client), migrations, schema });

        try {
          const db = drizzle(pool);
          const getter = vi.fn(() => db);
          const adapter = drizzleAdapter(getter, { schema });
          expect(getter).not.toHaveBeenCalled();
          await expect(adapter.checkSchema()).resolves.toEqual({ version: 2 });
          expect(getter).toHaveBeenCalledTimes(1);

          await db.transaction(async (tx) => {
            await expect(adapter.execute(command, { transaction: tx })).resolves.toMatchObject({
              ok: true,
            });
            await expect(
              adapter.read.resources.get(
                { tenantId: command.tenantId, id: "host" },
                { transaction: tx },
              ),
            ).resolves.toMatchObject({
              ...command.resource,
              version: 1,
            });
            expect(getter).toHaveBeenCalledTimes(1);

            await withClient(url, async () => {
              const independent = drizzleAdapter(drizzle(pool), { schema });
              await expect(
                independent.read.resources.get({ tenantId: command.tenantId, id: "host" }),
              ).resolves.toBeNull();
            });
          });

          await expect(
            adapter.read.resources.get({ tenantId: command.tenantId, id: "host" }),
          ).resolves.toMatchObject({
            ...command.resource,
            version: 1,
          });
          expect(getter).toHaveBeenCalledTimes(2);
          await expect(
            adapter.read.resources.get({ tenantId: "other-tenant", id: "host" }),
          ).resolves.toBeNull();
        } finally {
          await client.query(`DROP SCHEMA "${schema}" CASCADE`);
        }
      });
    },
  );

  it.each(["native", "owned", "nested"])(
    "keeps a winning write when separate adapters join one %s transaction",
    async (scope) => {
      const url = await getWorkerDatabaseUrl(inject);
      const schema = "drizzle_shared_commands";
      await withPool(url, async (pool, connection) => {
        await migrate({ executor: fromPg(connection), migrations, schema });
        try {
          const db = drizzle(pool);
          const first = drizzleAdapter(db, { schema });
          // A separately bundled copy must still join the same native session.
          const second = bundledAdapter(db, { schema });
          const create = { ...command, expectedVersion: 0 };
          type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
          async function compete(transaction: Tx) {
            const results = await Promise.all([
              first.execute(create, { transaction }),
              second.execute(create, { transaction }),
            ]);
            expect(results).toMatchObject([
              { ok: true },
              { ok: false, reason: "version_mismatch" },
            ]);
          }

          if (scope === "owned") await first.transaction!(compete);
          else if (scope === "nested") await db.transaction((tx) => tx.transaction(compete));
          else await db.transaction(compete);

          // Both results can be correct even if the loser's rollback erased the winner.
          await expect(
            first.read.resources.get({ tenantId: command.tenantId, id: "host" }),
          ).resolves.toMatchObject({ id: "host", version: 1 });
        } finally {
          await connection.query("DROP SCHEMA drizzle_shared_commands CASCADE");
        }
      });
    },
  );

  it("commits exactly one booking when two services compete on one native transaction", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = "drizzle_shared_services";
    await withPool(url, async (pool, connection) => {
      await migrate({ executor: fromPg(connection), migrations, schema });
      try {
        const db = drizzle(pool);
        const clock = { now: () => new Date("2099-01-02T00:00:00Z") };
        const service = () =>
          createBooking({ adapter: drizzleAdapter(db, { schema, clock }), clock }).forTenant(
            "visits",
          );
        const first = service();
        const second = service();
        const { id: bookingTypeId } = await createVisit(first);
        const request = { bookingTypeId, startsAt: "2099-01-02T09:00:00Z" };
        const results = await db.transaction((transaction) =>
          Promise.allSettled([
            first.bookings.create(request, { transaction }),
            second.bookings.create(request, { transaction }),
          ]),
        );

        const winner = results.find((result) => result.status === "fulfilled");
        const loser = results.find((result) => result.status === "rejected");
        expect(winner).toMatchObject({ value: { status: "confirmed" } });
        expect(loser).toMatchObject({ reason: { code: "SLOT_UNAVAILABLE" } });
        const { items } = await first.bookings.list({ bookingTypeId });
        expect(items).toEqual([winner?.value]);
      } finally {
        await connection.query("DROP SCHEMA drizzle_shared_services CASCADE");
      }
    });
  });

  it("binds block reads and writes to a native transaction and checks gaps after cancellation", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = "Clinic_Closures";
    await withPool(url, async (pool, connection) => {
      await migrate({ executor: fromPg(connection), migrations, schema });
      try {
        const db = drizzle(pool);
        const clock = { now: () => new Date("2099-01-02T08:00:00Z") };
        const adapter = drizzleAdapter(db, { schema, clock });
        const service = createBooking({ adapter, clock }).forTenant("clinic");
        const staff = service.staff();
        const type = await createVisit(service);
        const resourceId = type.assignments[0]!.resourceId;
        const startsAt = "2099-01-02T09:30:00.000Z";
        const request = { bookingTypeId: type.id, startsAt };
        const range = { from: startsAt, to: "2099-01-02T11:00:00Z" };
        const input = {
          resourceId,
          startsAt,
          endsAt: null,
          reason: "Repairs",
          idempotencyKey: "repairs",
        };
        const rollback = new Error("cancel draft");
        await expect(
          db.transaction(async (transaction) => {
            const block = await staff.blocks.create(input, { transaction });
            const visible = await staff.blocks.list({ resourceId, range }, { transaction });
            expect(visible.items).toEqual([block]);
            expect((await service.blocks.list({ resourceId, range })).items).toEqual([]);
            expect((await service.availability.check(request, { transaction })).available).toBe(
              false,
            );
            throw rollback;
          }),
        ).rejects.toBe(rollback);
        expect((await service.availability.check(request)).available).toBe(true);

        const block = await staff.blocks.create(input);
        const { resourceBlocks, idempotencyKeys } = createBookingSchema({ schema });
        expect(await db.select().from(resourceBlocks)).toMatchObject([
          { tenantId: "clinic", id: block.id, resourceId, reason: "Repairs", endsAt: null },
        ]);
        expect(await db.select().from(idempotencyKeys)).toMatchObject([
          { tenantId: "clinic", blockId: block.id, bookingId: null },
        ]);
        const options = { policy: { gapMinutes: 10 } };
        await staff.bookings.create({ ...request, startsAt: "2099-01-02T09:00:00Z" }, options);
        await service.transaction((tx) => tx.staff().blocks.cancel({ id: block.id }));
        expect((await service.blocks.list({ resourceId, range })).items).toEqual([]);
        expect((await staff.availability.check(request, options)).available).toBe(false);
        expect((await service.bookings.create(request)).startsAt).toBe(startsAt);
      } finally {
        await connection.query('DROP SCHEMA "Clinic_Closures" CASCADE');
      }
    });
  });

  it("reads timed holds and sweeps with the same Drizzle transaction", async () => {
    const url = await getWorkerDatabaseUrl(inject);
    const schema = "Drizzle_Holds";
    await withPool(url, async (pool, connection) => {
      await migrate({ executor: fromPg(connection), migrations, schema });
      try {
        const service = createBooking({
          adapter: drizzleAdapter(drizzle(pool), { schema }),
          clock: { now: () => new Date("2099-01-02T00:00:00Z") },
        }).forTenant("holds");
        const type = await createVisit(service);
        const hold = await service.bookings.hold({
          bookingTypeId: type.id,
          startsAt: "2099-01-02T09:00:00Z",
          ttlMinutes: 1,
        });
        expect(hold).toMatchObject({ status: "held", holdExpiresAt: expect.any(String) });
        await connection.query(
          `UPDATE "Drizzle_Holds".bookings SET hold_expires_at = date_trunc('milliseconds', clock_timestamp()) WHERE tenant_id = $1 AND id = $2`,
          ["holds", hold.id],
        );
        await service.transaction(async (scoped) => {
          await expect(scoped.maintenance.expireHolds()).resolves.toEqual({ expired: 1 });
          expect((await scoped.bookings.get({ id: hold.id }))?.status).toBe("expired");
          expect((await service.bookings.get({ id: hold.id }))?.status).toBe("held");
        });
        expect((await service.bookings.get({ id: hold.id }))?.status).toBe("expired");
      } finally {
        await connection.query('DROP SCHEMA "Drizzle_Holds" CASCADE');
      }
    });
  });

  it("preserves the missing-schema SCHEMA_OUTDATED error and required version", async () => {
    const url = await getWorkerDatabaseUrl(inject);

    await withPool(url, async (pool) => {
      const adapter = drizzleAdapter(drizzle(pool), { schema: "us008_missing" });
      await expect(adapter.checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "schema_missing", requiredVersion: 2 },
      });
    });
  });
});
