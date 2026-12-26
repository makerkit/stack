import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { migrations as conversationsMigrations } from "@makerkit/conversations/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { expect, test } from "vite-plus/test";
import { sharedInboxMigrations } from "../src/postgres.ts";
import { describeSchema, upgradeSql } from "./fixtures/catalog.ts";

const renameMarker = "-- PostgreSQL 18 and later store NOT NULL";

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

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
    .replace("target_schema text := 'my_schema';", "target_schema text := 'shared_inbox';")
    .replace(
      "target_tables text[] := ARRAY['my_table'];",
      "target_tables text[] := ARRAY['ticket', 'command', 'draft', 'inbound', 'delivery'];",
    );
}

/** A database holding both preview installs, upgraded into `conversations` first, as documented. */
async function previewWithConversationsUpgraded(executor: TransactionalSqlExecutor) {
  await executor.transaction((tx) =>
    tx.query(
      `${fixture("conversations-preview-schema.sql")}\n${fixture("preview-schema.sql")}`,
      [],
    ),
  );
  const conversationsUpgrade = readFileSync(
    new URL("../../conversations/test/fixtures/upgrade.sql", import.meta.url),
    "utf8",
  );
  await executor.transaction((tx) => tx.query(conversationsUpgrade, []));
}

// PGlite runs PostgreSQL 18+, where NOT NULL constraints are named pg_constraint rows. The
// local and CI PostgreSQL servers may be older, so this is where the upgrade SQL meets them.
test("the preview upgrade renames PostgreSQL 18 NOT NULL constraints to the fresh-install names", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await previewWithConversationsUpgraded(executor);
    await executor.transaction((tx) => tx.query(upgradeSql, []));
    await executor.transaction((tx) => tx.query(upgradeSql, []));
    await migrate({
      executor,
      migrations: conversationsMigrations,
      schema: "conversations",
      baseline: 1,
    });
    await migrate({
      executor,
      migrations: sharedInboxMigrations({ conversationsSchema: "conversations" }),
      schema: "shared_inbox",
      baseline: 1,
    });
    await migrate({ executor, migrations: conversationsMigrations, schema: "fresh_conversations" });
    await migrate({
      executor,
      migrations: sharedInboxMigrations({ conversationsSchema: "fresh_conversations" }),
      schema: "fresh_inbox",
    });

    const expected = (await describeSchema(executor, "fresh_inbox")).map((entry) =>
      entry.replaceAll("fresh_conversations", "conversations"),
    );
    expect(expected).toContain("constraint ticket.ticket_tenant_id_not_null NOT NULL tenant_id");
    const upgraded = await describeSchema(executor, "shared_inbox");
    expect(upgraded).toEqual(expected);
    expect(upgraded.filter((entry) => entry.includes("makerkit"))).toEqual([]);
  } finally {
    await database.close();
  }
});

test("incompatible draft and route IDs stop the preview upgrade before tables move", async () => {
  const database = new PGlite();
  const executor = fromPGlite(database);
  try {
    await previewWithConversationsUpgraded(executor);
    await executor.query(
      `INSERT INTO conversations.conversation VALUES ('t','case','case','one',0);
      INSERT INTO makerkit_inbox_ticket (tenant_id,conversation_id) VALUES ('t','case');
      INSERT INTO makerkit_inbox_draft (tenant_id,conversation_id,id,body,author_id,conversation_revision)
      VALUES ('t','case','bad'||chr(9)||'draft','hello','writer',0)`,
      [],
    );
    const upgrade = () => executor.transaction((tx) => tx.query(upgradeSql, []));
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    await executor.query(
      `UPDATE makerkit_inbox_draft SET id='d';
      INSERT INTO makerkit_inbox_inbound (tenant_id,conversation_id,mailbox,event_id)
      VALUES ('t','case','box','bad'||chr(9)||'event')`,
      [],
    );
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    // Supplementary characters use two UTF-16 units each. Check both sides of the limit.
    const atLimit = "😀".repeat(127) + "x";
    const update = "UPDATE makerkit_inbox_inbound SET event_id = $1";
    await executor.query(update, [atLimit + "x"]);
    await expect(upgrade()).rejects.toThrow("Incompatible preview ID");
    await executor.query(update, [atLimit]);
    await upgrade();
    expect((await executor.query("SELECT id FROM shared_inbox.draft", [])).rows).toEqual([
      { id: "d" },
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
    await previewWithConversationsUpgraded(executor);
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
