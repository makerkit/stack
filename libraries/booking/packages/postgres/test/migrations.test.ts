import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { migrate, plan } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { describe, expect, it } from "vite-plus/test";
import { postgresAdapter } from "../src/index.ts";
import { migrations } from "../src/migrations.ts";
import { catalogSnapshot, releaseCatalogSnapshotPath } from "./helpers/catalog-snapshot.ts";
import type { MigrationClient } from "./helpers/session.ts";

const baselineChecksum = "dc3abc380886cb3ab9fe409f640dcb71524f15fe33aa44f7b79ff204a150b8e6";

async function readMigrationFile(name: string): Promise<string> {
  return readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function withDatabase(
  run: (executor: TransactionalSqlExecutor, client: MigrationClient) => Promise<void>,
): Promise<void> {
  const database = new PGlite({ extensions: { btree_gist } });
  const client: MigrationClient = {
    async query(statement, values) {
      if (values !== undefined) return database.query<Record<string, unknown>>(statement, values);
      const results = await database.exec(statement);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
  try {
    await run(fromPGlite(database), client);
  } finally {
    await database.close();
  }
}

describe("Booking installation", () => {
  it("uses the canonical SQL as the only baseline", async () => {
    const files = await readdir(new URL("../migrations/", import.meta.url));
    expect(files.filter((name) => name.endsWith(".sql"))).toEqual(["0001_init.sql"]);
    const source = await readMigrationFile("0001_init.sql");
    expect(sha256(source)).toBe(baselineChecksum);
    expect(migrations.migrations).toEqual([{ version: 1, name: "0001_init.sql", sql: source }]);
  });

  it("installs the full schema, records one ledger row, and reruns without writes", async () => {
    await withDatabase(async (executor, client) => {
      const schema = "Command_Installation";
      expect((await plan({ executor, migrations, schema })).pending).toMatchObject([
        { namespace: "core", version: 1, name: "0001_init.sql" },
      ]);
      expect(await migrate({ executor, migrations, schema })).toMatchObject({
        version: 1,
        applied: [{ version: 1 }],
      });
      expect(await postgresAdapter(executor, { schema }).checkSchema()).toEqual({ version: 1 });
      expect(await catalogSnapshot(client, schema)).toBe(
        await readFile(releaseCatalogSnapshotPath, "utf8"),
      );
      expect((await migrate({ executor, migrations, schema })).applied).toEqual([]);
      expect(
        (
          await client.query(
            `SELECT namespace, version, name, checksum FROM "${schema}".schema_migrations
             ORDER BY version`,
          )
        ).rows,
      ).toEqual([
        { namespace: "core", version: 1, name: "0001_init.sql", checksum: baselineChecksum },
      ]);
    });
  });

  it("rejects a mismatched ledger without modifying the stored rows", async () => {
    await withDatabase(async (executor, client) => {
      await migrate({ executor, migrations });
      await client.query(
        "INSERT INTO booking.resources(tenant_id,id,kind,name) VALUES ('tenant','room','room','Room')",
      );
      // The preceding pre-release schema used a different command function.
      const checksum = "2f423beaaaddb72856a0c960e4a561cd920fab4bf281e9618c918cb85ed2db52";
      await client.query("UPDATE booking.schema_migrations SET checksum = $1 WHERE version = 1", [
        checksum,
      ]);
      await expect(migrate({ executor, migrations })).rejects.toMatchObject({
        code: "MIGRATION_CHECKSUM_MISMATCH",
      });
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "migration_checksum_mismatch" },
      });
      expect((await client.query("SELECT name FROM booking.resources")).rows).toEqual([
        { name: "Room" },
      ]);
      expect(
        (
          await client.query(
            "SELECT version, checksum FROM booking.schema_migrations WHERE version = 1",
          )
        ).rows,
      ).toEqual([{ version: 1, checksum }]);
    });
  });

  it("reports a missing installation and schema drift as SCHEMA_OUTDATED", async () => {
    await withDatabase(async (executor, client) => {
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "schema_missing", requiredVersion: 1, actualVersion: 0 },
      });
      await migrate({ executor, migrations });
      await client.query("ALTER TABLE booking.allocations DROP CONSTRAINT allocations_no_overlap");
      await expect(postgresAdapter(executor).checkSchema()).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "allocation_exclusion_missing", actualVersion: 1 },
      });
    });
  });
});
