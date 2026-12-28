import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { describe, expect, inject, it } from "vite-plus/test";
import { migrate as install } from "@makerkit/stack-kit/sql";
import { migrations } from "../../src/migrations.ts";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { postgresAdapter } from "../../src/postgres-adapter.ts";
import { checkSchema, migrate, sessionExecutor } from "../helpers/session.ts";
import type { MigrationClient } from "../helpers/session.ts";

async function withSchema(run: (client: Client, schema: string) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    const schema = `Startup_${randomUUID().replaceAll("-", "")}`;
    try {
      await run(client, schema);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
    }
  });
}

describe("startup compatibility on PostgreSQL 14/16/18", () => {
  it("reports missing schema/ledger and version zero without adopting existing objects", async () => {
    await withSchema(async (client, schema) => {
      const assertOutdated = async (reason: string) => {
        await expect(checkSchema({ client, schema })).rejects.toMatchObject({
          code: "SCHEMA_OUTDATED",
          details: {
            reason,
            value: schema,
            namespace: "core",
            requiredVersion: 3,
            actualVersion: 0,
          },
          message: expect.stringContaining(`makerkit-booking migrate --schema ${schema}`),
        });
      };
      await assertOutdated("schema_missing");
      expect(
        (await client.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1", [schema]))
          .rows,
      ).toEqual([]);
      await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
      await assertOutdated("ledger_missing");
      await migrate({ client, schema });
      await client.query(`DELETE FROM ${quoteIdent(schema)}.schema_migrations`);
      await assertOutdated("migrations_pending");
      await client.query(`DROP TABLE ${quoteIdent(schema)}.schema_migrations`);
      await assertOutdated("ledger_missing");
    });
  });

  it("upgrades v1 to v3 while preserving rows, grants, guarded commands and applied history", async () => {
    await withSchema(async (client, schema) => {
      const executor = sessionExecutor(client);
      const baseline = { ...migrations, migrations: migrations.migrations.slice(0, 1) };
      const installed = await install({ executor, schema, migrations: baseline });
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "migrations_pending", requiredVersion: 3, actualVersion: 1 },
      });
      expect(installed.applied).toMatchObject([{ version: 1, name: "0001_init.sql" }]);
      const s = quoteIdent(schema);
      const ledger = `SELECT * FROM ${s}.schema_migrations WHERE version = 1`;
      const history = (await client.query(ledger)).rows;
      await client.query(
        `INSERT INTO ${s}.schedules (tenant_id, id, name, time_zone, version)
         VALUES ('tenant', 'hours', 'Edited', 'UTC', 2), ('tenant', 'legacy', 'Old', 'UTC', 1)`,
      );
      await client.query(
        `GRANT EXECUTE ON FUNCTION ${s}.execute_command(jsonb) TO pg_read_all_settings`,
      );
      const functionIdentity = `SELECT oid, proacl FROM pg_catalog.pg_proc
        WHERE oid = '${s}.execute_command(jsonb)'::regprocedure`;
      const granted = (await client.query(functionIdentity)).rows;
      const adapter = postgresAdapter(executor, { schema });
      const guarded = {
        type: "schedule.delete",
        tenantId: "tenant",
        scheduleId: "hours",
        expectedVersion: 1,
      } as const;
      const clocked = postgresAdapter(executor, {
        schema,
        clock: fakeClock("2030-01-01T00:00:00Z"),
      });
      expect((await migrate({ client, schema })).applied).toMatchObject([
        { version: 2, name: "0002_resource_blocks.sql" },
        { version: 3, name: "0003_reschedule_block.sql" },
      ]);
      expect((await migrate({ client, schema })).applied).toEqual([]);
      expect(await adapter.checkSchema()).toEqual({ version: 3 });
      expect((await client.query(ledger)).rows).toEqual(history);
      expect((await client.query(functionIdentity)).rows).toEqual(granted);
      for (const writer of [adapter, clocked]) {
        await expect(writer.execute(guarded)).resolves.toEqual({
          ok: false,
          reason: "version_mismatch",
        });
      }
      expect(await adapter.read.schedules.get({ tenantId: "tenant", id: "hours" })).toMatchObject({
        name: "Edited",
        version: 2,
      });
      // The original low-level command remains valid without a version guard.
      const legacy = await client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
        JSON.stringify({ v: 1, type: "schedule.delete", tenantId: "tenant", scheduleId: "legacy" }),
      ]);
      expect(legacy.rows).toMatchObject([{ result: { ok: true, affected: 1 } }]);
    });
  });

  it("verifies the installed schema read-only, preserving ledger rows and accepting contiguous newer history", async () => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      const ledger = `${quoteIdent(schema)}.schema_migrations`;
      const before = await client.query(`SELECT * FROM ${ledger}`);
      const statements: string[] = [];
      const observing: MigrationClient = {
        async query(sql, values) {
          statements.push(sql);
          return client.query(sql, values);
        },
      };
      // PostgreSQL itself rejects writes even if an accidental write escapes observation.
      await client.query("BEGIN READ ONLY");
      try {
        expect(await checkSchema({ client: observing, schema })).toEqual({ version: 3 });
      } finally {
        await client.query("ROLLBACK");
      }
      expect(statements.every((sql) => sql.trimStart().startsWith("SELECT"))).toBe(true);
      expect(statements.some((sql) => sql.includes("advisory"))).toBe(false);
      expect((await client.query(`SELECT * FROM ${ledger}`)).rows).toEqual(before.rows);
      await client.query(
        `INSERT INTO ${ledger} (namespace, version, name, checksum)
         VALUES ('core', 4, '0004_future.sql', repeat('a', 64))`,
      );
      expect(await checkSchema({ client, schema })).toEqual({ version: 4 });
    });
  });

  it.each([
    ["checksum = repeat('0', 64)", "migration_checksum_mismatch"],
    ["name = 'edited'", "migration_history_invalid"],
    ["version = 4", "migration_history_invalid"],
  ])("rejects tampered history (%s)", async (update, reason) => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      await client.query(
        `UPDATE ${quoteIdent(schema)}.schema_migrations SET ${update} WHERE version = 1`,
      );
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason },
      });
    });
  });

  it("rejects a gap in forward history", async () => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      await client.query(
        `INSERT INTO ${quoteIdent(schema)}.schema_migrations (namespace, version, name, checksum)
         VALUES ('core', 5, '0005_future.sql', repeat('a', 64))`,
      );
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "migration_history_invalid", value: "core/4" },
      });
    });
  });

  it("treats rows of another namespace as foreign history, not Booking's", async () => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      await client.query(
        `UPDATE ${quoteIdent(schema)}.schema_migrations SET namespace = 'unknown'`,
      );
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "migrations_pending", actualVersion: 0 },
      });
    });
  });

  it.each([
    ["booking_events", "assign_event_position"],
    ["booking_events_pending", "flush_booking_event"],
  ])("rejects a disabled event trigger on %s", async (table, trigger) => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      await client.query(`ALTER TABLE ${quoteIdent(schema)}.${table} DISABLE TRIGGER ${trigger}`);
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "event_position_trigger_missing" },
      });
    });
  });

  it("rejects a missing block exclusion even when both migrations were applied", async () => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      await client.query(
        `ALTER TABLE ${quoteIdent(schema)}.resource_blocks DROP CONSTRAINT resource_blocks_no_overlap`,
      );
      await expect(checkSchema({ client, schema })).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "block_exclusion_missing", actualVersion: 3 },
      });
    });
  });

  it("sanitizes a real permission failure", async () => {
    await withSchema(async (client, schema) => {
      await migrate({ client, schema });
      // The integration harness uses an administrative connection. Borrow a built-in
      // role with no schema/ledger privileges and restore the installer afterward.
      await client.query("SET ROLE pg_read_all_settings");
      try {
        const error: unknown = await checkSchema({ client, schema }).catch(
          (failure: unknown) => failure,
        );
        expect(error).toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "schema_check_failed", value: "checkSchema" },
        });
        expect(JSON.stringify(error)).not.toMatch(/permission denied|42501|schema_migrations/);
      } finally {
        await client.query("RESET ROLE");
      }
    });
  });
});
