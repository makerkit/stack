import { PGlite } from "@electric-sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { migrations } from "../src/postgres.ts";
import { previewSchema } from "./postgres/fixtures/preview-schema.ts";
import { catalog, upgradeSql } from "./postgres/fixtures/upgrade.ts";

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
// The upgrade strips the makerkit_bulk_ prefix from every constraint in the schema, NOT NULL
// rows included, which yields the fresh-install names, so it needs no separate NOT NULL rename.
test("the preview upgrade leaves PostgreSQL 18 NOT NULL constraints with the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction((tx) => tx.query(previewSchema, []));
    await executor.transaction((tx) => tx.query(upgradeSql(), []));
    await executor.transaction((tx) => tx.query(upgradeSql(), []));
    await migrate({ executor, migrations, schema: "bulk_operations", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await catalog(executor, "fresh");
    expect(expected.constraints).toContainEqual({
      conname: "run_tenant_id_not_null",
      definition: "NOT NULL tenant_id",
    });
    const upgraded = await catalog(executor, "bulk_operations");
    expect(upgraded).toEqual(expected);
    expect(JSON.stringify(upgraded)).not.toMatch(/makerkit/i);
  } finally {
    await database.close();
  }
});
