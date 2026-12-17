import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createTemplateDatabase,
  readTestDatabaseUrl,
  withClient,
} from "@makerkit/booking-testing/integration";
import { migrate } from "./session.ts";
import type { MigrationClient } from "./session.ts";
import { validateSchemaName } from "../../src/internal/schema-name.ts";

/** Reviewed catalog of a fresh install at the latest migration version. */
export const releaseCatalogSnapshotPath = new URL(
  "../fixtures/schema-release.snapshot.txt",
  import.meta.url,
);

/**
 * Normalize identifier tokens, preserving string literals and all SQL expressions.
 * Only the installation schema and btree_gist's qualified gist_text_ops namespace vary.
 * Extension versions are server-managed (not library DDL) and are not snapshotted.
 * PG18's new NOT NULL constraint objects are excluded by the query: attnotnull below
 * records exactly the same property on PG14/16/18. No other constraints are excluded.
 */
export function normalizeCatalogDefinition(
  definition: string,
  schema: string,
  extensionSchema: string,
): string {
  const tokens =
    definition.match(
      /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[A-Za-z_][A-Za-z0-9_$]*|\s+|./gs,
    ) ?? [];
  return tokens
    .map((token, index) => {
      const identifier = token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token;
      if (tokens[index + 1] !== ".") return token;
      if (identifier === schema) return "__BOOKING_SCHEMA__";
      if (identifier === extensionSchema && tokens[index + 2] === "gist_text_ops") {
        return "__BTREE_GIST_SCHEMA__";
      }
      return token;
    })
    .join("");
}

/**
 * Read the installed schema into deterministic JSON-lines text using PostgreSQL catalogs.
 * Requires an exclusively borrowed session with no open transaction. A read-only transaction
 * pins search_path to pg_catalog for stable deparsing and always restores session settings.
 * Names, column order, types, defaults, nullability, constraint definitions and index
 * definitions remain significant. Unrelated application extensions are deliberately excluded.
 */
export async function catalogSnapshot(
  client: MigrationClient,
  schema = "booking",
): Promise<string> {
  validateSchemaName(schema);
  await client.query("BEGIN READ ONLY");
  try {
    await client.query("SET LOCAL search_path = pg_catalog");
    const extension = await client.query(`
      SELECT e.extname AS name, n.nspname AS schema
      FROM pg_catalog.pg_extension e
      JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
      WHERE e.extname = 'btree_gist'
    `);
    const extensionNamespace = extension.rows[0]?.schema;
    const extensionSchema = typeof extensionNamespace === "string" ? extensionNamespace : "";
    const tables = await client.query(
      `
      SELECT c.relname AS table, c.relkind AS kind, c.relpersistence AS persistence,
             c.relrowsecurity AS row_security, c.relforcerowsecurity AS force_row_security
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
    `,
      [schema],
    );
    const columns = await client.query(
      `
      SELECT c.relname AS table, a.attnum AS position, a.attname AS name,
             pg_catalog.format_type(a.atttypid, a.atttypmod) AS type,
             a.attnotnull AS not_null,
             pg_catalog.pg_get_expr(d.adbin, d.adrelid, false) AS default,
             a.attidentity AS identity, a.attgenerated AS generated,
             cn.nspname AS collation_schema, co.collname AS collation
      FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      LEFT JOIN pg_catalog.pg_collation co ON co.oid = a.attcollation
      LEFT JOIN pg_catalog.pg_namespace cn ON cn.oid = co.collnamespace
      WHERE n.nspname = $1 AND c.relkind IN ('r', 'p')
        AND a.attnum > 0 AND NOT a.attisdropped
    `,
      [schema],
    );
    const constraints = await client.query(
      `
      SELECT c.relname AS table, con.conname AS name, con.contype AS kind,
             pg_catalog.pg_get_constraintdef(con.oid, false) AS definition,
             con.condeferrable AS deferrable, con.condeferred AS initially_deferred,
             con.convalidated AS validated
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND con.contype <> 'n'
    `,
      [schema],
    );
    const indexes = await client.query(
      `
      SELECT t.relname AS table, c.relname AS name,
             pg_catalog.pg_get_indexdef(i.indexrelid, 0, false) AS definition,
             i.indisvalid AS valid, i.indisready AS ready
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
      JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = $1
    `,
      [schema],
    );
    const functions = await client.query(
      `SELECT p.proname AS name,
              pg_catalog.pg_get_function_identity_arguments(p.oid) AS arguments,
              pg_catalog.pg_get_function_result(p.oid) AS result,
              l.lanname AS language, p.prosecdef AS security_definer,
              p.proconfig AS settings, p.provolatile AS volatility,
              p.proisstrict AS strict, p.proparallel AS parallel,
              EXISTS (
                SELECT 1
                FROM pg_catalog.aclexplode(COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
                WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
              ) AS public_execute,
              p.prosrc AS source
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_catalog.pg_language l ON l.oid = p.prolang
       WHERE n.nspname = $1`,
      [schema],
    );
    const functionRows = functions.rows.map(({ source, ...row }) => ({
      ...row,
      source_checksum: createHash("sha256")
        .update(normalizeCatalogDefinition(String(source), schema, extensionSchema))
        .digest("hex"),
    }));

    const triggers = await client.query(
      `SELECT t.relname AS "table", g.tgname AS name,
        pg_catalog.pg_get_triggerdef(g.oid, false) AS definition, g.tgenabled AS enabled
        FROM pg_catalog.pg_trigger g
        JOIN pg_catalog.pg_class t ON t.oid = g.tgrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = $1 AND NOT g.tgisinternal`,
      [schema],
    );
    const sections = [
      ["extensions", extension.rows.map((row) => ({ ...row, schema: "__BTREE_GIST_SCHEMA__" }))],
      ["tables", tables.rows],
      ["columns", columns.rows],
      ["constraints", constraints.rows],
      ["indexes", indexes.rows],
      ...(triggers.rows.length ? [["triggers", triggers.rows] as const] : []),
      ...(functionRows.length === 0 ? [] : [["functions", functionRows] as const]),
    ] as const;
    return sections
      .map(([name, rows]) => {
        const lines = rows
          .map((row) =>
            JSON.stringify(
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  typeof value === "string" && (key === "definition" || key === "default")
                    ? normalizeCatalogDefinition(value, schema, extensionSchema)
                    : value,
                ]),
              ),
            ),
          )
          .sort();
        return `[${name}]\n${lines.join("\n")}\n`;
      })
      .join("\n");
  } finally {
    await client.query("ROLLBACK");
  }
}

// Explicit update command (from repository root), followed by review of the fixture diff:
// STACK_TEST_DATABASE_URL=... node_modules/.bin/vpx packages/postgres/test/helpers/catalog-snapshot.ts --update
// Creates/drops only a guarded scratch database; never writes an existing application schema.
if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  if (process.argv.slice(2).join(" ") !== "--update") {
    throw new Error("Usage: vpx packages/postgres/test/helpers/catalog-snapshot.ts --update");
  }
  const database = await createTemplateDatabase(readTestDatabaseUrl(process.env), {
    pkg: "snapshot",
  });
  try {
    const snapshot = await withClient(database.url, async (client) => {
      await migrate({ client });
      return catalogSnapshot(client);
    });
    await writeFile(releaseCatalogSnapshotPath, snapshot);
    console.log(
      "Updated schema-release.snapshot.txt; review every catalog change before committing.",
    );
  } finally {
    await database.drop();
  }
}
