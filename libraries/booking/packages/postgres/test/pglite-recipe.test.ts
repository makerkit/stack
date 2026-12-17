import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import { expect, it, vi } from "vite-plus/test";
import { migrations, postgresAdapter } from "../src/index.ts";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import { driverBooking, seedDriverReferences } from "./recipes/driver-fixtures.ts";

// PGlite boots a full PostgreSQL in WebAssembly per test; slow CI machines need more
// than the default 5 seconds.
vi.setConfig({ testTimeout: 30_000 });

// US020 folded spike; ADR-0003/0015/0016, R1/R3. Sequential only, never race evidence.
it("PGlite loads btree_gist, installs shipped migrations and rejects an overlap", async () => {
  const database = new PGlite({ extensions: { btree_gist } });
  try {
    await migrate({ executor: fromPGlite(database), migrations });
    await seedDriverReferences({ query: (text, params) => database.query(text, [...params]) });
    const create = async (id: string) =>
      database.query("SELECT booking.execute_command($1::jsonb) AS result", [
        JSON.stringify({ v: 1, ...driverBooking(id) }),
      ]);
    expect((await create("winner")).rows).toEqual([
      { result: { ok: true, bookingId: "winner", replayed: false, affected: 1 } },
    ]);
    expect((await create("overlap")).rows).toEqual([{ result: { ok: false, reason: "conflict" } }]);
  } finally {
    await database.close();
  }
}, 30_000);

// R3/R5/R6, C39/D7: exercise the public adapter over the same copy-paste transport.
it("PGlite maps rows and errors and rolls back joined commands without losing caller writes", async () => {
  const database = new PGlite({ extensions: { btree_gist } });
  try {
    const executor = fromPGlite(database);
    await migrate({ executor, migrations });
    const adapter = postgresAdapter(executor);
    await seedDriverReferences(executor);
    expect(await adapter.checkSchema()).toEqual({ version: 1 });

    await executor.transaction(async (transaction) => {
      await transaction.query(
        "UPDATE booking.resources SET name = $1 WHERE tenant_id = $2 AND id = $3",
        ["Caller write", "driver-tenant", "host"],
      );
      expect(await adapter.execute(driverBooking("winner"), { transaction })).toMatchObject({
        ok: true,
      });
      expect(await adapter.execute(driverBooking("overlap"), { transaction })).toEqual({
        ok: false,
        reason: "conflict",
      });
      const malformed = driverBooking("malformed");
      malformed.event.tenantId = "other-tenant";
      await expect(adapter.execute(malformed, { transaction })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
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
      startsAt: "2026-02-10T09:00:00.000Z",
      metadata: { note: "Bound ' quote; $1 stays data" },
    });
    expect(await adapter.read.bookings.get({ tenantId: "other-tenant", id: "winner" })).toBeNull();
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
  } finally {
    await database.close();
  }
}, 30_000);
