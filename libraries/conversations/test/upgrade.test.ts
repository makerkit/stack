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
    .replace("target_schema text := 'my_schema';", "target_schema text := 'conversations';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['conversation', 'message'];",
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
    await migrate({ executor, migrations, schema: "conversations", baseline: 1 });
    await migrate({ executor, migrations, schema: "fresh" });

    const expected = await describeSchema(executor, "fresh");
    expect(expected).toContain("constraint message.message_tenant_id_not_null NOT NULL tenant_id");
    const upgraded = await describeSchema(executor, "conversations");
    expect(upgraded).toEqual(expected);
    expect(upgraded.filter((entry) => entry.includes("makerkit"))).toEqual([]);
  } finally {
    await database.close();
  }
});

test("preview IDs and message keys must remain usable after upgrading", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await executor.query(
      `${previewSchema}
      INSERT INTO makerkit_conversation VALUES ('t','bad'||chr(9)||'id','case','one',1);`,
      [],
    );
    const upgrade = () => executor.transaction((tx) => tx.query(upgradeSql, []));
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    await executor.query(
      `UPDATE makerkit_conversation SET id='c';
      INSERT INTO makerkit_conversation_message
      (tenant_id,conversation_id,id,ordinal,request_key,author_id,body,visibility)
      VALUES ('t','c','m',1,'bad'||chr(9)||'key','agent','body','staff')`,
      [],
    );
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    // Supplementary characters use two UTF-16 units each. Check both sides of the limit.
    const atLimit = "😀".repeat(127) + "x";
    const update = "UPDATE makerkit_conversation_message SET request_key = $1";
    await executor.query(update, [atLimit + "x"]);
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    await executor.query(update, [atLimit]);
    await upgrade();
    expect(
      (await executor.query("SELECT request_key FROM conversations.message", [])).rows,
    ).toEqual([{ request_key: atLimit }]);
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
