import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import postgres from "postgres";
import { expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import { migrate } from "../helpers/session.ts";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import { driverBooking, seedDriverReferences } from "../recipes/driver-fixtures.ts";

// US020, ADR-0003/0015/0016/0020; R1/R3/R5/R6, C39/D7. Real PostgreSQL only.
it("postgres.js binds values and joins commands and reads to an exclusive caller transaction", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (client) => {
    // This worker database is private, but other files may already have migrated booking.
    await migrate({ client });
    const database = postgres(url, { prepare: false, max: 2 });
    const executor = fromPostgresJs(database);
    const adapter = postgresAdapter(executor);
    try {
      await seedDriverReferences(executor);
      expect(await adapter.checkSchema()).toEqual({ version: 2 });
      expect(
        (await executor.query<{ value: string }>("SELECT $1::text AS value", ["'; $1"])).rows,
      ).toEqual([{ value: "'; $1" }]);

      await executor.transaction(async (transaction) => {
        await transaction.query(
          "UPDATE booking.resources SET name = $1 WHERE tenant_id = $2 AND id = $3",
          ["Caller write", "driver-tenant", "host"],
        );
        expect(await adapter.execute(driverBooking("winner"), { transaction })).toMatchObject({
          ok: true,
        });
        expect(
          await adapter.read.bookings.get(
            { tenantId: "driver-tenant", id: "winner" },
            { transaction },
          ),
        ).toMatchObject({ startsAt: "2026-02-10T09:00:00.000Z" });
        // A separate pool session cannot observe this transaction's uncommitted command.
        expect(
          await adapter.read.bookings.get({ tenantId: "driver-tenant", id: "winner" }),
        ).toBeNull();
        expect(await adapter.execute(driverBooking("overlap"), { transaction })).toEqual({
          ok: false,
          reason: "conflict",
        });
        const malformed = driverBooking("malformed");
        malformed.event.tenantId = "other-tenant";
        await expect(adapter.execute(malformed, { transaction })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
        });
        // The failed command's savepoint leaves caller work and the session usable.
        expect(
          await adapter.read.resources.get(
            { tenantId: "driver-tenant", id: "host" },
            { transaction },
          ),
        ).toMatchObject({ name: "Caller write" });
      });
      expect(
        await adapter.read.bookings.get({ tenantId: "driver-tenant", id: "winner" }),
      ).toMatchObject({
        metadata: { note: "Bound ' quote; $1 stays data" },
      });
      expect(
        await adapter.read.bookings.get({ tenantId: "other-tenant", id: "winner" }),
      ).toBeNull();
      expect(
        await adapter.read.bookings.get({ tenantId: "driver-tenant", id: "overlap" }),
      ).toBeNull();

      expect(await adapter.execute(driverBooking("standalone-overlap"))).toEqual({
        ok: false,
        reason: "conflict",
      });

      const failure = new Error("Abort caller transaction");
      await expect(
        executor.transaction(async (transaction) => {
          await transaction.query(
            "UPDATE booking.resources SET name = $1 WHERE tenant_id = $2 AND id = $3",
            ["Rolled back", "driver-tenant", "host"],
          );
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(
        await adapter.read.resources.get({ tenantId: "driver-tenant", id: "host" }),
      ).toMatchObject({ name: "Caller write" });
      // Transaction values, including arrays, must pass through unchanged.
      expect(await executor.transaction(async () => ["one", "two"])).toEqual(["one", "two"]);

      // adapter.transaction(fn) must forward the driver's savepoint: without it, postgres.js
      // fails the whole composition after a command query raises, even when caught.
      const composedFailure = driverBooking("composed-malformed");
      composedFailure.event.tenantId = "other-tenant";
      const composed = await adapter.transaction!(async (transaction) => {
        await expect(adapter.execute(composedFailure, { transaction })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
        });
        const resource = await adapter.read.resources.get(
          { tenantId: "driver-tenant", id: "host" },
          { transaction },
        );
        return resource?.name;
      });
      expect(composed).toBe("Caller write");
    } finally {
      await database.end();
      // Delete only this fixture's tenant, leaving other stories' schemas and rows alone.
      await client.query("DELETE FROM booking.booking_events WHERE tenant_id = $1", [
        "driver-tenant",
      ]);
      await client.query("DELETE FROM booking.bookings WHERE tenant_id = $1", ["driver-tenant"]);
      await client.query("DELETE FROM booking.booking_types WHERE tenant_id = $1", [
        "driver-tenant",
      ]);
      await client.query("DELETE FROM booking.resources WHERE tenant_id = $1", ["driver-tenant"]);
    }
  });
});
