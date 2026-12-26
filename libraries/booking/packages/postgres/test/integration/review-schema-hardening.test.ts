import { seedTimestampRows } from "../helpers/seed-timestamp-rows.ts";
import { randomUUID } from "node:crypto";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { checkSchema, migrate, migrationSql } from "../helpers/session.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { renderMigration } from "../helpers/render-migration.ts";
import { createResourceReads } from "../../src/internal/reads/resources.ts";

async function fixture(run: (client: Client, schema: string) => Promise<void>) {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    const schema = `Review_${randomUUID().replaceAll("-", "")}`;
    try {
      await run(client, schema);
    } finally {
      await client.query("ROLLBACK");
      await client.query("RESET ALL");
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
    }
  });
}

describe("review schema hardening (ADR-0003/0008/0016)", () => {
  it.each(["migrate", "sql", "ddl"])(
    "PS1: rejects oversized keys under a hostile search_path (%s)",
    async (installer) => {
      await fixture(async (client, schema) => {
        const evil = `${schema}_evil`;
        await client.query(`CREATE SCHEMA ${quoteIdent(evil)}`);
        try {
          await client.query(
            `CREATE FUNCTION ${quoteIdent(evil)}.length(text) RETURNS int LANGUAGE sql IMMUTABLE AS 'SELECT 0'`,
          );
          await client.query(`SET search_path = ${quoteIdent(evil)}, pg_catalog, public`);
          const before = (await client.query("SHOW search_path")).rows;
          // Prove the attack is active before installation, rather than passing vacuously.
          expect((await client.query("SELECT length('hostile') AS value")).rows).toEqual([
            { value: 0 },
          ]);
          expect((await client.query("SELECT pg_catalog.length('hostile') AS value")).rows).toEqual(
            [{ value: 7 }],
          );
          if (installer === "migrate") {
            await migrate({ client, schema });
          } else {
            await client.query("BEGIN");
            const statement =
              installer === "sql" ? await migrationSql(schema) : renderMigration(undefined, schema);
            await client.query(statement);
            await client.query("COMMIT");
          }
          expect((await client.query("SHOW search_path")).rows).toEqual(before);
          await expect(
            client.query(
              `INSERT INTO ${quoteIdent(schema)}.idempotency_keys
          (tenant_id, scope, key, request_hash, expires_at)
          VALUES ('t', 's', $1, 'hash', '2026-12-01T00:00:00Z')`,
              ["k".repeat(1000)],
            ),
          ).rejects.toMatchObject({ code: "23514" });
        } finally {
          await client.query("RESET search_path");
          await client.query(`DROP SCHEMA ${quoteIdent(evil)} CASCADE`);
        }
      });
    },
  );

  it("PS2: default timestamps can be read through resource get and list", async () => {
    await fixture(async (client, schema) => {
      await migrate({ client, schema });
      const defaults = await client.query(
        `SELECT column_default FROM information_schema.columns
         WHERE table_schema = $1 AND data_type = 'timestamp with time zone'
           AND column_default IS NOT NULL`,
        [schema],
      );
      expect(defaults.rows.length).toBeGreaterThan(0);
      for (const row of defaults.rows) {
        expect(row.column_default).toContain("date_trunc('milliseconds'");
      }
      await client.query(`INSERT INTO ${quoteIdent(schema)}.resources (tenant_id, id, kind, name)
        VALUES ('t', 'r', 'room', 'Room')`);
      const executor: SqlExecutor = {
        async query<R>(statement: string, params: unknown[]) {
          const result = await client.query(statement, params);
          return { rows: result.rows as R[] };
        },
      };
      const reads = createResourceReads(executor, schema);
      expect(await reads.get({ tenantId: "t", id: "r" })).toMatchObject({ id: "r" });
      expect((await reads.list({ tenantId: "t", limit: 10 })).items).toHaveLength(1);
    });
  });

  it("PS2: every timestamp column rejects sub-millisecond writes", async () => {
    await fixture(async (client, schema) => {
      await migrate({ client, schema });
      const columns = await client.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = $1 AND data_type = 'timestamp with time zone'`,
        [schema],
      );
      await seedTimestampRows(client, schema);
      await client.query(`INSERT INTO ${quoteIdent(schema)}.resource_blocks
        (tenant_id, id, resource_id, starts_at, ends_at)
        VALUES ('precision', 'closure', 'r', '2026-02-10T12:00:00Z', '2026-02-10T13:00:00Z')`);
      await client.query("BEGIN");
      await client.query(`INSERT INTO ${quoteIdent(schema)}.booking_events_pending
        (tenant_id, id, booking_id, sequence, type, payload)
        VALUES ('test', 'pending', 'series', 1, 'created', '{}')`);
      await client.query(`INSERT INTO ${quoteIdent(schema)}.booking_webhook_cursors
        (tenant_id,consumer_id,position,lease_token,lease_until)
        VALUES ('test','endpoint',0,'token','2026-01-01T00:00:00Z')`);

      for (const column of columns.rows) {
        const table = String(column.table_name);
        const name = String(column.column_name);
        const quotedColumn = quoteIdent(name);
        await client.query("SAVEPOINT timestamp_precision");
        await expect(
          client.query(
            `UPDATE ${quoteIdent(schema)}.${quoteIdent(table)}
           SET ${quotedColumn} = pg_catalog.date_trunc('milliseconds',
             COALESCE(${quotedColumn}, '2026-01-01T00:00:00Z')) + interval '1 microsecond'`,
          ),
        ).rejects.toMatchObject({
          code: "23514",
          constraint:
            table === "resource_blocks" && name === "ends_at"
              ? "resource_blocks_check"
              : `${table}_${name}_check`,
        });
        await client.query("ROLLBACK TO SAVEPOINT timestamp_precision");
      }
      await client.query("ROLLBACK");
    });
  });

  it("DEC010: configuration versions default to one and reject zero", async () => {
    await fixture(async (client, schema) => {
      await migrate({ client, schema });
      const s = quoteIdent(schema);
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id,id,kind,name) VALUES ('t','r','room','Room')`,
      );
      await client.query(
        `INSERT INTO ${s}.schedules (tenant_id,id,name,time_zone) VALUES ('t','s','Schedule','UTC')`,
      );
      await client.query(
        `INSERT INTO ${s}.booking_types (tenant_id,id,name,duration_minutes) VALUES ('t','bt','Type',30)`,
      );
      for (const table of ["resources", "schedules", "booking_types"]) {
        expect((await client.query(`SELECT version FROM ${s}.${table}`)).rows).toEqual([
          { version: 1 },
        ]);
        await expect(client.query(`UPDATE ${s}.${table} SET version = 0`)).rejects.toMatchObject({
          code: "23514",
        });
      }
    });
  });

  it.each([
    ["REPEATABLE READ", "sql"],
    ["SERIALIZABLE", "sql"],
    ["REPEATABLE READ", "migrate"],
    ["SERIALIZABLE", "migrate"],
  ])("PS4: rejects %s before migration DDL (%s)", async (isolation, installer) => {
    await fixture(async (client, schema) => {
      if (installer === "sql") {
        const script = await migrationSql(schema);
        await client.query(`BEGIN ISOLATION LEVEL ${isolation}`);
        await expect(client.query(script)).rejects.toMatchObject({
          code: "P0001",
          detail: "UNSUPPORTED_ISOLATION",
        });
        await client.query("ROLLBACK");
      } else {
        await client.query(`SET default_transaction_isolation = '${isolation}'`);
        await expect(migrate({ client, schema })).rejects.toMatchObject({
          code: "UNSUPPORTED_ISOLATION",
        });
      }
      expect(
        (await client.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1", [schema]))
          .rows,
      ).toEqual([]);
    });
  });

  it.each([false, true])(
    "PS5: detects exclusion drift despite a valid ledger (lookalike CHECK=%s)",
    async (lookalike) => {
      await fixture(async (client, schema) => {
        await migrate({ client, schema });
        const table = `${quoteIdent(schema)}.allocations`;
        const definition = (
          await client.query<{ definition: string }>(
            `SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
           WHERE conrelid = $1::regclass AND conname = 'allocations_no_overlap'`,
            [table],
          )
        ).rows[0]?.definition;
        if (!definition) throw new Error("Expected the installed exclusion constraint");
        await client.query(`ALTER TABLE ${table} DROP CONSTRAINT allocations_no_overlap`);
        if (lookalike) {
          await client.query(
            `ALTER TABLE ${quoteIdent(schema)}.allocations ADD CONSTRAINT allocations_no_overlap CHECK (true)`,
          );
        }
        await expect(checkSchema({ client, schema })).rejects.toMatchObject({
          code: "SCHEMA_OUTDATED",
          message: expect.stringContaining("has drifted"),
          details: { reason: "allocation_exclusion_missing", actualVersion: 2 },
        });
        expect((await migrate({ client, schema })).applied).toEqual([]);
        await expect(checkSchema({ client, schema })).rejects.toThrow(
          "restore the allocations_no_overlap",
        );
        if (lookalike)
          await client.query(`ALTER TABLE ${table} DROP CONSTRAINT allocations_no_overlap`);
        await client.query(
          `ALTER TABLE ${table} ADD CONSTRAINT allocations_no_overlap ${definition}`,
        );
        await expect(checkSchema({ client, schema })).resolves.toEqual({ version: 2 });
      });
    },
  );

  it("PS6: rejects BC override dates at write time", async () => {
    await fixture(async (client, schema) => {
      await migrate({ client, schema });
      const s = quoteIdent(schema);
      await client.query(
        `INSERT INTO ${s}.schedules (tenant_id,id,name,time_zone) VALUES ('t','s','Schedule','UTC')`,
      );
      await expect(
        client.query(`INSERT INTO ${s}.schedule_overrides (tenant_id,id,schedule_id,date)
        VALUES ('t','o','s','0044-03-15 BC')`),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
});
