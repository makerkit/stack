import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { checkSchema, defineMigrations, migrate, plan, renderSql } from "../../src/sql/index.ts";
import type { Migration, MigrationSet, SqlExecutor } from "../../src/sql/index.ts";
import type { OpenDatabase, OpenDatabaseFn } from "./database.ts";
import { SchemaJanitor } from "./database.ts";

const init: Migration = {
  version: 1,
  name: "0001_init",
  sql: `CREATE TABLE __SCHEMA__.item (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO __SCHEMA__.item (id) VALUES ('seed');`,
};

// Unqualified names land in the target schema: migrations run with it first on search_path.
const addTag: Migration = {
  version: 2,
  name: "0002_tag",
  sql: `CREATE TABLE tag (item_id text NOT NULL REFERENCES item (id), label text NOT NULL);
DO $$ BEGIN PERFORM 1; END $$;`,
};

const failing: Migration = {
  version: 2,
  name: "0002_broken",
  sql: "CREATE TABLE __SCHEMA__.half_done (id int); SELECT * FROM __SCHEMA__.missing_table;",
};

function set(migrations: Migration[], namespace = "kit_test"): MigrationSet {
  return defineMigrations({ namespace, defaultSchema: "kit_test", migrations });
}

async function tables(executor: SqlExecutor, schema: string): Promise<string[]> {
  const { rows } = await executor.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY 1`,
    [schema],
  );
  return rows.map((row) => row.name);
}

async function ledger(executor: SqlExecutor, schema: string) {
  const { rows } = await executor.query<{
    namespace: string;
    version: number;
    name: string;
    checksum: string;
    applied_at: unknown;
  }>(
    `SELECT namespace, version, name, checksum, applied_at::text AS applied_at
     FROM "${schema}".schema_migrations ORDER BY namespace, version`,
    [],
  );
  return rows;
}

/** Runs one script in a transaction through the executor, as an external tool would. */
async function runScript(executor: OpenDatabase["executor"], script: string): Promise<void> {
  await executor.transaction(async (tx) => {
    await tx.query(script, []);
  });
}

/** Registers the migration behaviour tests against one database and driver. */
export function migrationSuite(label: string, open: OpenDatabaseFn): void {
  describe(`migrations (${label})`, () => {
    let database: OpenDatabase;
    const janitor = new SchemaJanitor();

    beforeAll(async () => {
      database = await open();
    });

    afterAll(async () => {
      await janitor.drop(database.executor);
      await database.close();
    });

    test("a fresh install creates the schema, runs every migration and records the ledger", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const migrations = set([init, addTag]);

      const result = await migrate({ executor, migrations, schema });

      expect(result).toMatchObject({ schema, namespace: "kit_test", version: 2, baselined: [] });
      expect(result.applied.map((entry) => entry.version)).toEqual([1, 2]);
      expect(result.applied[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
      expect(await tables(executor, schema)).toEqual(["item", "schema_migrations", "tag"]);
      const rows = await ledger(executor, schema);
      expect(rows.map(({ namespace, version, name }) => ({ namespace, version, name }))).toEqual([
        { namespace: "kit_test", version: 1, name: "0001_init" },
        { namespace: "kit_test", version: 2, name: "0002_tag" },
      ]);
      expect(rows.map((row) => row.checksum)).toEqual(
        result.applied.map((entry) => entry.checksum),
      );

      await expect(checkSchema({ executor, migrations, schema })).resolves.toEqual({
        schema,
        namespace: "kit_test",
        version: 2,
      });
      const report = await plan({ executor, migrations, schema });
      expect(report.version).toBe(2);
      expect(report.pending).toEqual([]);
    });

    test("rerunning is a no-op that keeps ledger timestamps", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const migrations = set([init, addTag]);
      await migrate({ executor, migrations, schema });
      const before = await ledger(executor, schema);

      const again = await migrate({ executor, migrations, schema });

      expect(again.applied).toEqual([]);
      expect(again.version).toBe(2);
      expect(await ledger(executor, schema)).toEqual(before);
      const { rows } = await executor.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${schema}".item`,
        [],
      );
      expect(rows[0]?.n).toBe(1);
    });

    test("only pending migrations run after an upgrade", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await migrate({ executor, migrations: set([init]), schema });

      const before = await plan({ executor, migrations: set([init, addTag]), schema });
      expect(before.applied.map((entry) => entry.version)).toEqual([1]);
      expect(before.pending.map((entry) => entry.version)).toEqual([2]);
      await expect(
        checkSchema({ executor, migrations: set([init, addTag]), schema }),
      ).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "migrations_pending", requiredVersion: 2, actualVersion: 1 },
      });

      const result = await migrate({ executor, migrations: set([init, addTag]), schema });
      expect(result.applied.map((entry) => entry.version)).toEqual([2]);
    });

    test("a changed applied migration is refused before any DDL", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await migrate({ executor, migrations: set([init]), schema });
      const edited = set([{ ...init, sql: `${init.sql}\n-- edited` }, addTag]);

      const refusal = {
        code: "MIGRATION_CHECKSUM_MISMATCH",
        details: { namespace: "kit_test", version: 1 },
      };
      await expect(migrate({ executor, migrations: edited, schema })).rejects.toMatchObject(
        refusal,
      );
      await expect(plan({ executor, migrations: edited, schema })).rejects.toMatchObject(refusal);
      await expect(checkSchema({ executor, migrations: edited, schema })).rejects.toMatchObject(
        refusal,
      );
      expect(await tables(executor, schema)).toEqual(["item", "schema_migrations"]);
    });

    test("a renamed applied migration and gaps in the history are refused", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await migrate({ executor, migrations: set([init, addTag]), schema });

      await expect(
        migrate({ executor, migrations: set([{ ...init, name: "0001_renamed" }, addTag]), schema }),
      ).rejects.toMatchObject({
        code: "MIGRATION_HISTORY_INVALID",
        details: { reason: "name_mismatch" },
      });

      await executor.query(`DELETE FROM "${schema}".schema_migrations WHERE version = 1`, []);
      await expect(
        migrate({ executor, migrations: set([init, addTag]), schema }),
      ).rejects.toMatchObject({
        code: "MIGRATION_HISTORY_INVALID",
        details: { reason: "version_gap", version: 1 },
      });
    });

    test("history newer than the code is refused by migrate but accepted by checkSchema", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await migrate({ executor, migrations: set([init, addTag]), schema });
      const older = set([init]);

      await expect(migrate({ executor, migrations: older, schema })).rejects.toMatchObject({
        code: "MIGRATION_HISTORY_INVALID",
        details: { reason: "unknown_version", version: 2 },
      });
      await expect(checkSchema({ executor, migrations: older, schema })).resolves.toMatchObject({
        version: 2,
      });
    });

    test("a failing migration rolls the whole run back", async () => {
      const { executor } = database;
      const schema = janitor.name();

      const error = await migrate({ executor, migrations: set([init, failing]), schema }).catch(
        (caught: unknown) => caught,
      );

      expect(error).toMatchObject({
        code: "MIGRATION_FAILED",
        details: { namespace: "kit_test", version: 2 },
      });
      expect((error as Error).cause).toBeDefined();
      expect(await tables(executor, schema)).toEqual([]);
      await expect(
        checkSchema({ executor, migrations: set([init]), schema }),
      ).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "schema_missing" },
      });
    });

    test("a mixed-case custom schema is quoted and preserved", async () => {
      const { executor } = database;
      const schema = janitor.name("Kit_Mixed");
      await migrate({ executor, migrations: set([init, addTag]), schema });

      expect(await tables(executor, schema)).toEqual(["item", "schema_migrations", "tag"]);
      expect(await tables(executor, schema.toLowerCase())).toEqual([]);
    });

    test("libraries sharing a schema keep separate histories by namespace", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const other: Migration = {
        version: 1,
        name: "0001_other",
        sql: "CREATE TABLE __SCHEMA__.other (id int);",
      };
      await migrate({ executor, migrations: set([init]), schema });
      const result = await migrate({ executor, migrations: set([other], "other_lib"), schema });

      expect(result.applied.map((entry) => entry.name)).toEqual(["0001_other"]);
      expect(
        (await ledger(executor, schema)).map((row) => `${row.namespace}/${row.version}`),
      ).toEqual(["kit_test/1", "other_lib/1"]);
      await expect(
        checkSchema({ executor, migrations: set([init]), schema }),
      ).resolves.toMatchObject({
        version: 1,
      });
    });

    test("a custom placeholder renders the schema and keeps checksums over the unrendered text", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const legacy = defineMigrations({
        namespace: "legacy_lib",
        defaultSchema: "legacy_lib",
        placeholder: "__LEGACY_SCHEMA__",
        migrations: [
          { version: 1, name: "0001_init", sql: "CREATE TABLE __LEGACY_SCHEMA__.legacy (id int);" },
        ],
      });

      const result = await migrate({ executor, migrations: legacy, schema });

      expect(await tables(executor, schema)).toEqual(["legacy", "schema_migrations"]);
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode("CREATE TABLE __LEGACY_SCHEMA__.legacy (id int);"),
      );
      const expected = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      expect(result.applied[0]?.checksum).toBe(expected);
      expect(await renderSql({ migrations: legacy, schema })).not.toContain("__LEGACY_SCHEMA__");
    });

    test("a schema holding objects without a ledger is not adopted unless baselined", async () => {
      const { executor } = database;
      const schema = janitor.name();
      // A preview install: the version 1 objects exist, the ledger does not.
      await executor.query(
        `CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".item (id text PRIMARY KEY)`,
        [],
      );
      const migrations = set([init, addTag]);

      await expect(migrate({ executor, migrations, schema })).rejects.toMatchObject({
        code: "SCHEMA_UNMANAGED",
        details: { reason: "objects_without_ledger" },
      });
      await expect(plan({ executor, migrations, schema })).rejects.toMatchObject({
        code: "SCHEMA_UNMANAGED",
      });

      const result = await migrate({ executor, migrations, schema, baseline: 1 });
      expect(result.baselined.map((entry) => entry.version)).toEqual([1]);
      expect(result.applied.map((entry) => entry.version)).toEqual([2]);
      expect((await ledger(executor, schema)).map((row) => row.version)).toEqual([1, 2]);
      // Version 1 did not run: its seed row is absent.
      const { rows } = await executor.query(`SELECT id FROM "${schema}".item`, []);
      expect(rows).toEqual([]);
    });

    test("an empty pre-provisioned schema with default privileges is installed, not refused", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const otherwise = janitor.name();
      const migrations = set([init]);
      for (const name of [schema, otherwise]) {
        await executor.query(
          `CREATE SCHEMA "${name}"; ALTER DEFAULT PRIVILEGES IN SCHEMA "${name}" GRANT SELECT ON TABLES TO PUBLIC`,
          [],
        );
      }

      await expect(plan({ executor, migrations, schema })).resolves.toMatchObject({ version: 0 });
      await expect(migrate({ executor, migrations, schema })).resolves.toMatchObject({
        version: 1,
      });
      await runScript(executor, await renderSql({ migrations, schema: otherwise }));
      expect(await tables(executor, otherwise)).toEqual(["item", "schema_migrations"]);
    });

    test("baseline refuses a missing or empty schema and records nothing", async () => {
      const { executor } = database;
      const missing = janitor.name();
      const empty = janitor.name();
      await executor.query(
        `CREATE SCHEMA "${empty}"; ALTER DEFAULT PRIVILEGES IN SCHEMA "${empty}" GRANT SELECT ON TABLES TO PUBLIC`,
        [],
      );
      const migrations = set([init, addTag]);

      for (const schema of [missing, empty]) {
        await expect(migrate({ executor, migrations, schema, baseline: 1 })).rejects.toMatchObject({
          code: "BASELINE_SCHEMA_EMPTY",
          details: { schema, namespace: "kit_test", baseline: 1 },
        });
        expect(await tables(executor, schema)).toEqual([]);
      }
      await expect(checkSchema({ executor, migrations, schema: missing })).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "schema_missing" },
      });

      // A ledger alone is not the baselined objects either.
      await migrate({ executor, migrations: set([init], "other_lib"), schema: empty });
      await executor.query(`DROP TABLE "${empty}".item`, []);
      await expect(
        migrate({ executor, migrations, schema: empty, baseline: 1 }),
      ).rejects.toMatchObject({
        code: "BASELINE_SCHEMA_EMPTY",
      });
    });

    test("references render after hashing, so checksums ignore the referenced schema", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const target = janitor.name();
      const withReference = (fallback: string) =>
        defineMigrations({
          namespace: "kit_refs",
          defaultSchema: "kit_refs",
          references: { TARGET_SCHEMA: { default: fallback } },
          migrations: [
            {
              version: 1,
              name: "0001_init",
              sql: "CREATE TABLE __SCHEMA__.link (id int REFERENCES __TARGET_SCHEMA__.target (id));",
            },
          ],
        });
      await executor.query(
        `CREATE SCHEMA "${target}"; CREATE TABLE "${target}".target (id int PRIMARY KEY)`,
        [],
      );

      const result = await migrate({
        executor,
        migrations: withReference("kit_target"),
        schema,
        references: { TARGET_SCHEMA: target },
      });

      const { rows } = await executor.query<{ target: string }>(
        `SELECT n.nspname AS target FROM pg_catalog.pg_constraint k
         JOIN pg_catalog.pg_class c ON c.oid = k.confrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE k.conrelid = '"${schema}".link'::regclass AND k.contype = 'f'`,
        [],
      );
      expect(rows).toEqual([{ target }]);
      const other = await plan({ executor, migrations: withReference("elsewhere"), schema });
      expect(other.applied[0]?.checksum).toBe(result.applied[0]?.checksum);
      const script = await renderSql({
        migrations: withReference("kit_target"),
        schema,
        references: { TARGET_SCHEMA: target },
      });
      expect(script).toContain(`"${target}".target`);
      expect(script).not.toContain("__TARGET_SCHEMA__");
      await expect(
        migrate({ executor, migrations: withReference("kit_target"), references: { OTHER: "x" } }),
      ).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { path: "references.OTHER", reason: "unknown" },
      });
      await expect(
        renderSql({
          migrations: withReference("kit_target"),
          references: { TARGET_SCHEMA: "public" },
        }),
      ).rejects.toMatchObject({
        code: "INVALID_SCHEMA",
        details: { path: "references.TARGET_SCHEMA", reason: "reserved" },
      });
    });

    test("a foreign schema_migrations table is never written to", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await executor.query(
        `CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".schema_migrations (version text)`,
        [],
      );
      await expect(
        migrate({ executor, migrations: set([init]), schema, baseline: 1 }),
      ).rejects.toMatchObject({
        code: "SCHEMA_UNMANAGED",
        details: { reason: "foreign_ledger" },
      });
    });

    test("a view, sequence or materialized view named schema_migrations is not mistaken for an empty schema", async () => {
      const { executor } = database;
      const tool = janitor.name();
      await executor.query(
        `CREATE SCHEMA "${tool}";
         CREATE TABLE "${tool}".history (namespace text, version int4, name text, checksum text, applied_at timestamptz)`,
        [],
      );
      // Another tool's objects that happen to share the ledger's name. The view has the
      // ledger's columns and is automatically updatable, so inserts would land in history.
      const foreign = {
        view: `CREATE VIEW %s.schema_migrations AS SELECT namespace, version, name, checksum, applied_at FROM "${tool}".history`,
        sequence: "CREATE SEQUENCE %s.schema_migrations",
        "materialized view": `CREATE MATERIALIZED VIEW %s.schema_migrations AS SELECT namespace, version, name, checksum, applied_at FROM "${tool}".history`,
      };
      const migrations = set([init]);

      for (const [kind, ddl] of Object.entries(foreign)) {
        const schema = janitor.name();
        const scripted = janitor.name();
        for (const name of [schema, scripted]) {
          await executor.query(`CREATE SCHEMA "${name}"; ${ddl.replace("%s", `"${name}"`)}`, []);
        }
        const refusal = { code: "SCHEMA_UNMANAGED", details: { reason: "foreign_ledger" } };

        await expect(migrate({ executor, migrations, schema }), kind).rejects.toMatchObject(
          refusal,
        );
        await expect(
          migrate({ executor, migrations, schema, baseline: 1 }),
          kind,
        ).rejects.toMatchObject(refusal);
        await expect(plan({ executor, migrations, schema }), kind).rejects.toMatchObject(refusal);
        await expect(checkSchema({ executor, migrations, schema }), kind).rejects.toMatchObject(
          refusal,
        );
        await expect(
          runScript(executor, await renderSql({ migrations, schema: scripted })),
          kind,
        ).rejects.toMatchObject({ message: expect.stringContaining("SCHEMA_UNMANAGED") });
        expect(await tables(executor, schema), kind).toEqual([]);
        expect(await tables(executor, scripted), kind).toEqual([]);
      }
      const { rows } = await executor.query(`SELECT * FROM "${tool}".history`, []);
      expect(rows).toEqual([]);
    });

    test("checkSchema reports a missing ledger", async () => {
      const { executor } = database;
      const schema = janitor.name();
      await executor.query(`CREATE SCHEMA "${schema}"`, []);
      await expect(
        checkSchema({ executor, migrations: set([init]), schema }),
      ).rejects.toMatchObject({
        code: "SCHEMA_OUTDATED",
        details: { reason: "ledger_missing", actualVersion: 0, requiredVersion: 1 },
      });
    });

    test("migrate refuses REPEATABLE READ transactions", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const repeatableRead = {
        query: executor.query.bind(executor),
        transaction: <T>(fn: (tx: SqlExecutor) => Promise<T>) =>
          executor.transaction(async (tx) => {
            await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
            return fn(tx);
          }),
      };
      await expect(
        migrate({ executor: repeatableRead, migrations: set([init]), schema }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_ISOLATION",
        details: { isolation: "repeatable read" },
      });
    });

    test("migrate rejects invalid input before touching the database", async () => {
      const { executor } = database;
      const migrations = set([init]);
      await expect(migrate({ executor, migrations, schema: "public" })).rejects.toMatchObject({
        code: "INVALID_SCHEMA",
      });
      await expect(
        migrate({
          executor: { query: (sql: string) => executor.query(sql, []) } as never,
          migrations,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { path: "executor" } });
      await expect(migrate({ executor, migrations, baseline: 2 })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { path: "baseline", reason: "unknown_version" },
      });
    });

    test("renderSql run statement by statement outside a transaction fails before any DDL", async () => {
      const { executor } = database;
      const schema = janitor.name();
      const script = await renderSql({ migrations: set([init]), schema });
      // Each top-level statement starts at the beginning of a line with one of these; the
      // migration SQL and DO bodies here have no such line. This is how psql without -1
      // runs the file: every statement commits on its own.
      const statements = script.split(/\n(?=SELECT pg_catalog\.|SET LOCAL |DO )/);
      expect(statements.length).toBeGreaterThan(4);

      let failure: unknown;
      for (const statement of statements) {
        failure = await executor.query(statement, []).then(
          () => undefined,
          (error: unknown) => error,
        );
        if (failure !== undefined) break;
      }

      expect(failure).toMatchObject({
        message: expect.stringContaining("UNSUPPORTED_ISOLATION"),
      });
      expect(await tables(executor, schema)).toEqual([]);
      // Sent as one message, the statements share an implicit transaction and succeed.
      await executor.query(script, []);
      expect(await tables(executor, schema)).toEqual(["item", "schema_migrations"]);
    });

    test("renderSql installs, reruns as a no-op and interoperates with migrate", async () => {
      const { executor } = database;
      const schema = janitor.name("Kit_Render");
      const v1Script = await renderSql({ migrations: set([init]), schema });
      const script = await renderSql({ migrations: set([init, addTag]), schema });
      expect(script).not.toContain("__SCHEMA__");

      await runScript(executor, v1Script);
      await runScript(executor, script);
      await runScript(executor, script);

      expect((await ledger(executor, schema)).map((row) => row.version)).toEqual([1, 2]);
      const result = await migrate({ executor, migrations: set([init, addTag]), schema });
      expect(result.applied).toEqual([]);
      // The script restores the caller's search_path before the transaction ends.
      await executor.transaction(async (tx) => {
        await tx.query("SET LOCAL search_path = caller_path", []);
        await tx.query(script, []);
        const { rows } = await tx.query<{ search_path: string }>("SHOW search_path", []);
        expect(rows[0]?.search_path).toBe("caller_path");
      });

      const edited = await renderSql({
        migrations: set([{ ...init, sql: `${init.sql}\n-- edited` }]),
        schema,
      });
      await expect(runScript(executor, edited)).rejects.toMatchObject({
        message: expect.stringContaining("MIGRATION_CHECKSUM_MISMATCH"),
      });
    });
  });
}
