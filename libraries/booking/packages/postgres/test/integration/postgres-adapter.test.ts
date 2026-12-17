import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { BookingError } from "@makerkit/booking";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingAdapter, BookingCommand } from "@makerkit/booking/adapter";
import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { postgresAdapter } from "../../src/index.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrate } from "../helpers/session.ts";

const schema = "Public_Adapter";
const at = "2026-02-10T09:00:00.000Z";
const command: BookingCommand = {
  type: "resource.upsert",
  tenantId: "a",
  resource: {
    id: "resource",
    tenantId: "a",
    kind: "person",
    name: "Host",
    defaultScheduleId: null,
    metadata: {},
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
  },
};

async function fixture(run: (adapter: BookingAdapter<SqlExecutor>) => Promise<void>) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (client) => {
    await migrate({ client, schema });
    const pool = new Pool({ connectionString: url });
    try {
      await run(postgresAdapter(fromPg(pool), { schema }));
      // The adapter does not own the pool lifecycle.
      expect((await pool.query("SELECT 1 AS alive")).rows).toEqual([{ alive: 1 }]);
    } finally {
      await pool.end();
      await client.query(`DROP SCHEMA "Public_Adapter" CASCADE`);
    }
  });
}

// ADR-0016/0020, R3/R5/R6. Test the adapter directly; PRD 11 composition is pending.
describe("public postgres adapter transaction composition", () => {
  it("persists raw command instants in the canonical form used by the memory adapter", async () => {
    await fixture(async (adapter) => {
      const short = "2026-02-10T09:00Z";
      const resource = { ...command.resource, createdAt: short, updatedAt: short };
      expect(await adapter.execute({ ...command, resource })).toMatchObject({ ok: true });
      expect(await adapter.read.resources.get({ tenantId: "a", id: resource.id })).toMatchObject({
        createdAt: at,
        updatedAt: at,
      });
      expect(resource.createdAt).toBe(short);
    });
  });

  it("reads command writes before commit in the same library-owned transaction", async () => {
    await fixture(async (adapter) => {
      expect(await adapter.checkSchema()).toEqual({ version: 1 });
      await adapter.transaction!(async (transaction) => {
        expect(await adapter.execute(command, { transaction })).toMatchObject({
          ok: true,
          affected: 1,
        });
        expect(
          await adapter.read.resources.get({ tenantId: "a", id: "resource" }, { transaction }),
        ).toMatchObject({ name: "Host", version: 1, createdAt: at });
        expect(
          await adapter.read.resources.get({ tenantId: "b", id: "resource" }, { transaction }),
        ).toBeNull();
        // A different pool session cannot see the uncommitted resource.
        expect(await adapter.read.resources.get({ tenantId: "a", id: "resource" })).toBeNull();
      });
      expect(await adapter.read.resources.get({ tenantId: "a", id: "resource" })).toMatchObject({
        name: "Host",
        version: 1,
      });
    });
  });

  it("rolls back commands when the callback throws", async () => {
    await fixture(async (adapter) => {
      const failure = new BookingError("VALIDATION_FAILED", "Abort composition.");
      await expect(
        adapter.transaction!(async (transaction) => {
          await adapter.execute(command, { transaction });
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(await adapter.read.resources.get({ tenantId: "a", id: "resource" })).toBeNull();
    });
  });

  it("retries the whole callback after a forced PostgreSQL serialization failure", async () => {
    await fixture(async (adapter) => {
      let calls = 0;
      await adapter.transaction!(async (transaction) => {
        calls++;
        await adapter.execute(command, { transaction });
        if (calls === 1) {
          // PostgreSQL raises a real SQLSTATE inside the owned session after a write.
          await transaction.query(
            "DO $body$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'forced serialization failure'; END $body$",
            [],
          );
        }
        expect(
          await adapter.read.resources.get({ tenantId: "a", id: "resource" }, { transaction }),
        ).toMatchObject({ version: 1 });
      });
      expect(calls).toBe(2);
      // Version 1 proves that the first attempt's upsert was rolled back completely.
      expect(await adapter.read.resources.get({ tenantId: "a", id: "resource" })).toMatchObject({
        version: 1,
      });
    });
  });
});
