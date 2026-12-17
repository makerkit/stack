import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { migrations } from "../src/postgres.ts";
import { describeSchema, upgradeSql } from "./fixtures/catalog.ts";

const renameMarker = "-- PostgreSQL 18 and later store NOT NULL";

const previewSchema = readFileSync(
  new URL("./fixtures/preview-schema.sql", import.meta.url),
  "utf8",
);

/** The NOT NULL rename block in the upgrade fixture. */
function migratingRenameNotNull(): string {
  const sql = upgradeSql;
  return sql.slice(sql.indexOf(renameMarker));
}

/** docs/snippets/rename-not-null.sql with this library's schema and tables filled in. */
function canonicalRenameNotNull(): string {
  return readFileSync(
    new URL("../../../docs/snippets/rename-not-null.sql", import.meta.url),
    "utf8",
  )
    .replace("target_schema text := 'my_schema';", "target_schema text := 'approvals';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['approval', 'event'];",
    );
}

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
test("the preview upgrade renames PostgreSQL 18 NOT NULL constraints to the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction((tx) => tx.query(previewSchema, []));
    await executor.transaction((tx) => tx.query(upgradeSql, []));
    await executor.transaction((tx) => tx.query(upgradeSql, []));
    await migrate({ executor, migrations, schema: "approvals", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await describeSchema(executor, "fresh");
    expect(expected).toContain(
      "constraint approval.approval_tenant_id_not_null NOT NULL tenant_id",
    );
    const upgraded = await describeSchema(executor, "approvals");
    expect(upgraded).toEqual(expected);
    expect(upgraded.filter((entry) => entry.includes("makerkit"))).toEqual([]);
  } finally {
    await database.close();
  }
});

test("the upgrade stops before orphaning a preview subject or replay key", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(previewSchema, []);
    await executor.query(
      `INSERT INTO makerkit_approval_request
      (tenant_id,type,subject_id,id,subject_version,request_key,requested_by)
      VALUES ('team','review','order','a','v1','request','owner');
      INSERT INTO makerkit_approval_event
      (tenant_id,type,subject_id,approval_id,key,action,actor_id,revision)
      VALUES ('team','review','order','a','bad' || chr(9) || 'key','request','owner',0)`,
      [],
    );
    await expect(executor.transaction((tx) => tx.query(upgradeSql, []))).rejects.toThrow(
      "Incompatible preview ID",
    );
    await executor.query(
      `UPDATE makerkit_approval_event SET key = 'request';
      UPDATE makerkit_approval_request SET subject_version = 'bad' || chr(9) || 'version'`,
      [],
    );
    await expect(executor.transaction((tx) => tx.query(upgradeSql, []))).rejects.toThrow(
      "Incompatible preview ID",
    );
    await executor.query("UPDATE makerkit_approval_request SET subject_version='v1'", []);
    await executor.transaction((tx) => tx.query(upgradeSql, []));
    expect((await executor.query("SELECT key FROM approvals.event", [])).rows).toEqual([
      { key: "request" },
    ]);
  } finally {
    await database.close();
  }
});

test("the upgrade embeds the shared NOT NULL rename snippet verbatim", () => {
  expect(migratingRenameNotNull()).toBe(canonicalRenameNotNull());
});

test("the NOT NULL rename stops when run in a separate transaction from the upgrade", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.transaction((tx) => tx.query(previewSchema, []));
    const sql = upgradeSql;
    const split = sql.indexOf(renameMarker);
    // As psql runs a file without -1: each block commits on its own.
    await executor.transaction((tx) => tx.query(sql.slice(0, split), []));
    await expect(executor.transaction((tx) => tx.query(sql.slice(split), []))).rejects.toThrow(
      "stack.upgrade_schema is not set",
    );
  } finally {
    await database.close();
  }
});
