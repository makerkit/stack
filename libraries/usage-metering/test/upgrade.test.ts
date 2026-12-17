import { PGlite } from "@electric-sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { migrations } from "../src/postgres.ts";
import { previewSchema } from "./fixtures/preview-schema.ts";
import {
  canonicalRenameNotNull,
  describeSchema,
  migratingRenameNotNull,
  upgradeSql,
} from "./fixtures/upgrade.ts";

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
test("the preview upgrade renames PostgreSQL 18 NOT NULL constraints to the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA legacy; SET LOCAL search_path TO legacy`, []);
      await tx.query(previewSchema, []);
    });
    await executor.transaction((tx) => tx.query(upgradeSql("legacy", "upgraded"), []));
    await executor.transaction((tx) => tx.query(upgradeSql("legacy", "upgraded"), []));
    await migrate({ executor, migrations, schema: "upgraded", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await describeSchema(executor, "fresh");
    expect(expected).toContainEqual({
      kind: "constraint",
      name: "event.event_tenant_id_not_null",
      definition: "NOT NULL tenant_id",
    });
    const upgraded = await describeSchema(executor, "upgraded");
    expect(upgraded).toEqual(expected);
    expect(upgraded.filter(({ name }) => name.includes("makerkit"))).toEqual([]);
  } finally {
    await database.close();
  }
});

test("the upgrade embeds the shared NOT NULL rename snippet verbatim", () => {
  expect(migratingRenameNotNull()).toBe(canonicalRenameNotNull());
});

test("the upgrade stops, changing nothing, when the NOT NULL rename names another schema", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA legacy; SET LOCAL search_path TO legacy`, []);
      await tx.query(previewSchema, []);
    });
    await migrate({ executor, migrations, schema: "usage_metering" });
    await expect(
      executor.transaction((tx) =>
        tx.query(upgradeSql("legacy", "upgraded", "usage_metering"), []),
      ),
    ).rejects.toThrow(
      "The upgrade block recorded schema upgraded, but target_schema is usage_metering",
    );
    const { rows } = await executor.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_catalog.pg_class WHERE relnamespace = 'legacy'::regnamespace`,
      [],
    );
    expect(rows[0]?.count).toBeGreaterThan(0);
    await expect(
      executor.query(`SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'upgraded'`, []),
    ).resolves.toEqual({ rows: [] });
  } finally {
    await database.close();
  }
});

test("the NOT NULL rename stops when run in a separate transaction from the upgrade", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA legacy; SET LOCAL search_path TO legacy`, []);
      await tx.query(previewSchema, []);
    });
    const sql = upgradeSql("legacy", "upgraded");
    const split = sql.indexOf("-- PostgreSQL 18 and later store NOT NULL");
    // As psql runs a file without -1: each block commits on its own.
    await executor.transaction((tx) => tx.query(sql.slice(0, split), []));
    await expect(executor.transaction((tx) => tx.query(sql.slice(split), []))).rejects.toThrow(
      "stack.upgrade_schema is not set",
    );
  } finally {
    await database.close();
  }
});
