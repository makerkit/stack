import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { describe, expect, inject, it } from "vite-plus/test";
import { checkSchema, migrate, migrationSql } from "../helpers/session.ts";
import { catalogSnapshot } from "../helpers/catalog-snapshot.ts";

async function withSchemas(
  run: (client: Client, schema: string, comparison: string) => Promise<void>,
  useDefault = false,
): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    const schema = useDefault ? "booking" : `Sql_${randomUUID().replaceAll("-", "")}`;
    const comparison = `Programmatic_${randomUUID().replaceAll("-", "")}`;
    try {
      await run(client, schema, comparison);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(comparison)} CASCADE`);
    }
  });
}

describe("rendered installation SQL (renderSql) on PostgreSQL 14/16/18", () => {
  it("restores the caller's search_path after pinning it for the run (DEC008)", async () => {
    await withSchemas(async (client, schema) => {
      await client.query("BEGIN");
      await client.query("SET LOCAL search_path = public, pg_catalog");
      await client.query(await migrationSql(schema));

      const after = await client.query<{ search_path: string }>("SHOW search_path");
      expect(after.rows).toEqual([{ search_path: "public, pg_catalog" }]);
    });
  });

  it("rolls the command and both ledger entries back with the caller transaction", async () => {
    await withSchemas(async (client, schema) => {
      const s = quoteIdent(schema);
      const script = await migrationSql(schema);
      await client.query("BEGIN");
      await client.query(script);
      expect(await checkSchema({ client, schema })).toEqual({ version: 3 });
      expect(
        (await client.query(`SELECT version, name FROM ${s}.schema_migrations ORDER BY version`))
          .rows,
      ).toEqual([
        { version: 1, name: "0001_init.sql" },
        { version: 2, name: "0002_resource_blocks.sql" },
        { version: 3, name: "0003_reschedule_block.sql" },
      ]);
      await client.query("ROLLBACK");
      const result = await client.query(
        `SELECT to_regprocedure('${s}.execute_command(jsonb)') AS command,
          to_regclass('${s}.schema_migrations') AS ledger`,
      );
      expect(result.rows).toEqual([{ command: null, ledger: null }]);
    });
  });

  it.each([false, true])(
    "runs twice in one caller transaction with catalog and ledger parity (default=%s)",
    async (useDefault) => {
      await withSchemas(async (client, schema, comparison) => {
        const script = await migrationSql(useDefault ? undefined : schema);
        const ledger = `${quoteIdent(schema)}.schema_migrations`;
        await client.query("BEGIN");
        // A marker proves the script leaves the caller's transaction open.
        await client.query("CREATE TEMP TABLE caller_marker (id integer) ON COMMIT DROP");
        await client.query(script);
        const first = await client.query(`SELECT * FROM ${ledger}`);
        await client.query(script);
        expect((await client.query(`SELECT * FROM ${ledger}`)).rows).toEqual(first.rows);
        await client.query("INSERT INTO caller_marker VALUES (1)");
        await client.query("COMMIT");
        expect((await migrate({ client, schema })).applied).toEqual([]);
        expect((await migrate({ client, schema: comparison })).applied).toHaveLength(3);
        expect(await catalogSnapshot(client, schema)).toBe(
          await catalogSnapshot(client, comparison),
        );
        const identity = "namespace, version, name, checksum";
        expect(
          (await client.query(`SELECT ${identity} FROM ${ledger} ORDER BY version`)).rows,
        ).toEqual(
          (
            await client.query(
              `SELECT ${identity} FROM ${quoteIdent(comparison)}.schema_migrations ORDER BY version`,
            )
          ).rows,
        );
      }, useDefault);
    },
  );

  it.each([
    ["checksum = repeat('0', 64)", "MIGRATION_CHECKSUM_MISMATCH"],
    ["name = 'edited'", "MIGRATION_HISTORY_INVALID"],
    ["version = 4", "MIGRATION_HISTORY_INVALID"],
  ])("rejects changed history (%s), aborting the encompassing transaction", async (edit, code) => {
    await withSchemas(async (client, schema) => {
      await migrate({ client, schema });
      const ledger = `${quoteIdent(schema)}.schema_migrations`;
      await client.query(`UPDATE ${ledger} SET ${edit} WHERE version = 1`);
      const before = (await client.query(`SELECT * FROM ${ledger}`)).rows;
      await client.query("BEGIN");
      await client.query(`CREATE TABLE ${quoteIdent(schema)}.caller_change (id integer)`);
      await expect(client.query(await migrationSql(schema))).rejects.toMatchObject({
        code: "P0001",
        detail: code,
      });
      await expect(client.query("SELECT 1")).rejects.toMatchObject({ code: "25P02" });
      await client.query("ROLLBACK");
      expect((await client.query(`SELECT * FROM ${ledger}`)).rows).toEqual(before);
      expect(
        (
          await client.query("SELECT to_regclass($1) AS object", [
            `${quoteIdent(schema)}.caller_change`,
          ])
        ).rows,
      ).toEqual([{ object: null }]);
    });
  });

  it.each(["populated", "unknown version"])(
    "refuses %s without adopting or repairing it",
    async (fixture) => {
      await withSchemas(async (client, schema) => {
        const s = quoteIdent(schema);
        if (fixture === "populated") {
          await client.query(`CREATE SCHEMA ${s}; CREATE TABLE ${s}.unrelated (id integer)`);
        } else {
          await migrate({ client, schema });
          await client.query(
            `INSERT INTO ${s}.schema_migrations (namespace, version, name, checksum) SELECT namespace, 4, 'future.sql', checksum FROM ${s}.schema_migrations WHERE version = 1`,
          );
        }
        const before = await catalogSnapshot(client, schema);
        await client.query("BEGIN");
        await expect(client.query(await migrationSql(schema))).rejects.toMatchObject({
          detail: fixture === "populated" ? "SCHEMA_UNMANAGED" : "MIGRATION_HISTORY_INVALID",
        });
        await client.query("ROLLBACK");
        expect(await catalogSnapshot(client, schema)).toBe(before);
      });
    },
  );

  it("initializes an empty schema and rolls back its DDL and ledger with the caller", async () => {
    await withSchemas(async (client, schema) => {
      await client.query(`CREATE SCHEMA ${quoteIdent(schema)}`);
      const script = await migrationSql(schema);
      await client.query("BEGIN");
      await client.query(script);
      await client.query("ROLLBACK");
      expect(
        (
          await client.query(
            "SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1",
            [schema],
          )
        ).rows,
      ).toEqual([]);
      await client.query("BEGIN");
      await client.query(script);
      await client.query("COMMIT");
      expect((await migrate({ client, schema })).applied).toEqual([]);
    });
  });
});
