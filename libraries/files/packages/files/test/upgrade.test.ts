import { PGlite } from "@electric-sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { migrations } from "../src/postgres.ts";
import { previewSchema } from "./postgres/fixtures/preview-schema.ts";
import {
  canonicalRenameNotNull,
  catalog,
  upgradeBlocks,
  upgradeSql,
} from "./postgres/fixtures/upgrade.ts";

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
test("the preview upgrade renames PostgreSQL 18 NOT NULL constraints to the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction((tx) => tx.query(previewSchema, []));
    await executor.transaction((tx) => tx.query(upgradeSql(), []));
    await executor.transaction((tx) => tx.query(upgradeSql(), []));
    await migrate({ executor, migrations, schema: "files", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await catalog(executor, "fresh");
    expect(expected.constraints).toContainEqual({
      conname: "file_tenant_id_not_null",
      definition: "NOT NULL tenant_id",
    });
    const upgraded = await catalog(executor, "files");
    expect(upgraded).toEqual(expected);
    expect(JSON.stringify(upgraded)).not.toMatch(/makerkit/i);
  } finally {
    await database.close();
  }
});

test("the upgrade embeds the shared NOT NULL rename snippet verbatim", () => {
  expect(upgradeBlocks().renameNotNull).toBe(canonicalRenameNotNull());
});

test("the NOT NULL rename stops when run in a separate transaction from the upgrade", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction((tx) => tx.query(previewSchema, []));
    const { upgrade, renameNotNull } = upgradeBlocks();
    // As psql runs a file without -1: each block commits on its own.
    await executor.transaction((tx) => tx.query(upgrade, []));
    await expect(executor.transaction((tx) => tx.query(renameNotNull, []))).rejects.toThrow(
      "stack.upgrade_schema is not set",
    );
  } finally {
    await database.close();
  }
});
