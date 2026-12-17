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
    await migrate({ executor, migrations, schema: "data_exports", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await catalog(executor, "fresh");
    expect(expected.constraints).toContainEqual({
      on_part: false,
      conname: "run_tenant_id_not_null",
      definition: "NOT NULL tenant_id",
    });
    const upgraded = await catalog(executor, "data_exports");
    expect(upgraded).toEqual(expected);
    expect(JSON.stringify(upgraded)).not.toMatch(/makerkit/i);
  } finally {
    await database.close();
  }
});

test("preview upgrades block unreadable IDs and partially written files until resolved", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(previewSchema, []);
    await executor.query(
      `INSERT INTO makerkit_export_run
      (tenant_id,id,actor_id,snapshot,columns,expires_at,next_part,cursor,row_count)
      VALUES ('t','e','bad' || chr(9) || 'actor','s','["A"]',now()+interval '1 hour',2,'next',1);
      INSERT INTO makerkit_export_part VALUES ('t','e',0,'"A"'),('t','e',1,'""')`,
      [],
    );
    const upgrade = () => executor.transaction((tx) => tx.query(upgradeSql(), []));
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    await executor.query("UPDATE makerkit_export_run SET actor_id='owner'", []);
    await expect(upgrade()).rejects.toThrow("Unfinished preview export");
    await executor.query("UPDATE makerkit_export_run SET status='ready', cursor=NULL", []);
    await executor.query(
      `INSERT INTO makerkit_export_run (tenant_id,id,actor_id,snapshot,columns,expires_at)
      VALUES ('t','header','owner','s','["-5"]',now()+interval '1 hour');
      INSERT INTO makerkit_export_part VALUES ('t','header',0,'"''-5"')`,
      [],
    );
    await expect(upgrade()).rejects.toThrow("Unfinished preview export");
    await executor.query("UPDATE makerkit_export_run SET status='cancelled' WHERE id='header'", []);
    await upgrade();
    expect(
      (await executor.query("SELECT body FROM data_exports.part WHERE part = 1", [])).rows,
    ).toEqual([{ body: '""' }]);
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
