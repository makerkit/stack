import { ident, migrate, sql, sqlSession } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fromPostgresJs } from "@makerkit/stack-kit/sql/postgres-js";
import pg from "pg";
import postgres from "postgres";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createBulkOperations } from "../../src/index.ts";
import type { BulkAction } from "../../src/index.ts";
import { migrations, postgresBulkOperationsStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, uniqueSchema } from "./environment.ts";
import { previewSchema } from "./fixtures/preview-schema.ts";
import { catalog, upgradeSql } from "./fixtures/upgrade.ts";

const tagAll: BulkAction = {
  key: "tag",
  version: "1",
  authorize: async () => true,
  mutate: async () => "changed",
};

describeWithDatabase("PostgreSQL", () => {
  const schemas = {
    library: uniqueSchema(),
    host: uniqueSchema("bulk_host"),
    legacy: uniqueSchema("preview_public"),
    legacyIds: uniqueSchema("legacy_ids"),
    upgradedIds: uniqueSchema("upgraded_ids"),
    upgraded: uniqueSchema(),
    marks: uniqueSchema("bulk_marks"),
  };
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: databaseUrl });
    await migrate({ executor: fromPg(pool), migrations, schema: schemas.library });
  });

  afterAll(async () => {
    for (const schema of Object.values(schemas)) {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await pool?.end();
  });

  test("an interpolated hostile selection value is bound, so the table survives", async () => {
    const host = `"${schemas.host}"`;
    await pool.query(
      `CREATE SCHEMA ${host}; CREATE TABLE ${host}.subscriber (workspace text, id text);
       INSERT INTO ${host}.subscriber VALUES ('east', '1'), ('east', '2')`,
    );
    const executor = fromPg(pool);
    const bulk = createBulkOperations({
      store: postgresBulkOperationsStore(executor, { schema: schemas.library }),
      resolveAction: () => tagAll,
      enqueue: async () => undefined,
    }).forTenant("east");
    const select = (workspace: string) =>
      sql`SELECT id AS record_id, NULL::text AS expected_version
          FROM ${ident(schemas.host, "subscriber")}
          WHERE workspace = ${workspace}`;
    const snapshot = (runId: string, workspace: string) =>
      bulk.snapshot({
        runId,
        actorId: "operator",
        action: "tag",
        version: "1",
        mode: "queue",
        selection: select(workspace),
        maxItems: 10,
      });

    expect(await snapshot("hostile", "east'; DROP TABLE subscriber; --")).toEqual({
      status: "created",
      total: 0,
    });
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${host}.subscriber`)).rows[0].n).toBe(
      2,
    );
    expect(await snapshot("east", "east")).toEqual({ status: "created", total: 2 });
  });

  test("a wrapped postgres.js transaction can commit after a caught enqueue SQL error", async () => {
    const database = postgres(databaseUrl!, { onnotice() {} });
    try {
      const executor = fromPostgresJs(database);
      const bulk = createBulkOperations({
        store: postgresBulkOperationsStore(executor, { schema: schemas.library }),
        resolveAction: () => tagAll,
        async enqueue({ tx }) {
          await tx.query("SELECT 1 / 0", []);
        },
      }).forTenant("wrapped");
      const run = {
        actorId: "operator",
        action: "tag",
        version: "1",
        selection: sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`,
        maxItems: 1,
      };
      await executor.transaction(async (tx) => {
        // postgres.js tracks failed statements within its own native savepoint callback.
        const joined = bulk.inTransaction({
          [sqlSession]: tx[sqlSession],
          query: tx.query.bind(tx),
          savepoint: tx.savepoint!.bind(tx),
        });
        await expect(
          joined.snapshot({ ...run, runId: "failed", mode: "queue" }),
        ).rejects.toMatchObject({ code: "22012" });
        await joined.snapshot({ ...run, runId: "saved", mode: "preview" });
      });
      await expect(bulk.report({ runId: "failed" })).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await bulk.report({ runId: "saved" })).toMatchObject({ status: "preview", total: 1 });
    } finally {
      await database.end();
    }
  });

  test("text int4 results still yield numeric totals, checkpoints and outcome counts", async () => {
    const textPool = new pg.Pool({
      connectionString: databaseUrl,
      types: {
        getTypeParser(oid, format) {
          return oid === pg.types.builtins.INT4 ? String : pg.types.getTypeParser(oid, format);
        },
      },
    });
    try {
      const client = createBulkOperations({
        store: postgresBulkOperationsStore(fromPg(textPool), { schema: schemas.library }),
        resolveAction: () => tagAll,
        enqueue: async () => undefined,
      }).forTenant("text-counts");
      const runId = "text";
      const snapshot = await client.snapshot({
        runId,
        actorId: "operator",
        action: "tag",
        version: "1",
        mode: "queue",
        maxItems: 2,
        selection: sql`SELECT n::text AS record_id, NULL::text AS expected_version FROM generate_series(1,2) n`,
      });
      expect(snapshot).toEqual({ status: "created", total: 2 });
      expect(await client.batch({ runId, expectedDone: 0, batchSize: 1 })).toMatchObject({
        status: "more",
        done: 1,
      });
      expect(await client.batch({ runId, expectedDone: 1, batchSize: 1 })).toMatchObject({
        status: "done",
        done: 2,
      });
      expect(await client.report({ runId })).toMatchObject({
        done: 2,
        total: 2,
        remaining: 0,
        changed: 2,
        unchanged: 0,
        refused: 0,
        stale: 0,
      });
    } finally {
      await textPool.end();
    }
  });

  test("the upgrade refuses IDs the worker cannot resume and preserves the old checkpoint", async () => {
    const { legacyIds, upgradedIds } = schemas;
    const executor = fromPg(pool);
    await executor.transaction(async (tx) => {
      await tx.query(
        `CREATE SCHEMA "${legacyIds}"; SET LOCAL search_path TO "${legacyIds}"; ${previewSchema}`,
        [],
      );
      await tx.query(
        `INSERT INTO makerkit_bulk_run
        (tenant_id,run_id,actor_id,action,action_version,selection_mode,status,total,done,changed)
        VALUES ('t',repeat('a',256),'actor','tag','1','queue','running',2,1,1)`,
        [],
      );
    });
    const sql = upgradeSql()
      .replaceAll("public.", legacyIds + ".")
      .replaceAll("bulk_operations", upgradedIds);
    const upgrade = () => executor.transaction((tx) => tx.query(sql, []));
    await expect(upgrade()).rejects.toThrow(/run_id/);
    const table = `"${legacyIds}".makerkit_bulk_run`;
    await pool.query(`UPDATE ${table} SET run_id = repeat('🚀',128)`);
    await expect(upgrade()).rejects.toThrow(/run_id/);
    // A confirmation can commit before the worker upgrade and be retried afterwards.
    await pool.query(`UPDATE ${table} SET run_id = repeat('🚀',127) || 'a',
                       selection_mode = 'preview', actor_id = repeat('b',256)`);
    await expect(upgrade()).rejects.toThrow(/actor_id/);
    await pool.query(`UPDATE ${table} SET actor_id = 'actor'`);
    await upgrade();
    expect((await pool.query(`SELECT done FROM "${upgradedIds}".run`)).rows).toEqual([{ done: 1 }]);
  });

  test("the upgrade moves a preview install into the schema and baselines it", async () => {
    const legacy = `"${schemas.legacy}"`;
    // A stand-in for `public`, so the test never touches objects outside its own schemas.
    await pool.query(`CREATE SCHEMA ${legacy}; SET search_path TO ${legacy}; ${previewSchema}`);
    await pool.query("RESET search_path");
    await pool.query(
      `INSERT INTO ${legacy}.makerkit_bulk_run
         (tenant_id, run_id, actor_id, action, action_version, selection_mode, status, total, stop_code)
       VALUES ('east', 'revoked', 'operator', 'tag', '1', 'queue', 'refused', 1, 'permission_revoked'),
              ('east', 'pending', 'operator', 'tag', '1', 'preview', 'preview', 1, NULL);
       INSERT INTO ${legacy}.makerkit_bulk_item (tenant_id, run_id, record_id)
       VALUES ('east', 'revoked', 'a'), ('east', 'pending', 'b');
       CREATE TABLE ${legacy}.tag_delivery (tenant_id text, run_id text,
         FOREIGN KEY (tenant_id, run_id) REFERENCES ${legacy}.makerkit_bulk_run)`,
    );
    const upgrade = upgradeSql()
      .replaceAll("public.", `${schemas.legacy}.`)
      .replaceAll("bulk_operations", schemas.upgraded);
    await pool.query(`BEGIN; ${upgrade}; COMMIT`);
    // Idempotent: the preview tables are gone, so a second run does nothing.
    await pool.query(`BEGIN; ${upgrade}; COMMIT`);

    const executor = fromPg(pool);
    const result = await migrate({ executor, migrations, schema: schemas.upgraded, baseline: 1 });
    expect(result.baselined.map((migration) => migration.version)).toEqual([1]);
    const upgraded = await catalog(executor, schemas.upgraded);
    expect(upgraded).toEqual(await catalog(executor, schemas.library));
    expect(JSON.stringify(upgraded)).not.toMatch(/makerkit/i);

    const bulk = createBulkOperations({
      store: postgresBulkOperationsStore(executor, { schema: schemas.upgraded }),
      resolveAction: () => tagAll,
      enqueue: async () => undefined,
    }).forTenant("east");
    expect(await bulk.report({ runId: "revoked" })).toMatchObject({
      status: "stopped",
      code: "permission_revoked",
      remaining: 1,
    });
    expect(await bulk.confirm({ runId: "pending", actorId: "operator" })).toEqual({
      status: "confirmed",
    });
    expect(await bulk.batch({ runId: "pending", expectedDone: 0, batchSize: 10 })).toMatchObject({
      status: "done",
      done: 1,
    });
  });

  test("the upgrade raises when it finds neither the preview tables nor the upgraded ones", async () => {
    // The preview tables live outside the schema the SQL names, so the block finds nothing. The
    // transaction is rolled back, so the target schema it creates never persists.
    const upgrade = upgradeSql()
      .replaceAll("public.", `${uniqueSchema("preview_public")}.`)
      .replaceAll("bulk_operations", uniqueSchema());
    const client = await pool.connect();
    try {
      await expect(client.query(`BEGIN; ${upgrade}`)).rejects.toThrow(
        /Found neither .*makerkit_bulk_run nor .*\.run/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  test("batches on distinct executors that name one pg connection queue on it", async () => {
    // Run "a" holds its savepoint open until "b" has had every chance to run, then rolls back.
    // Interleaved, "b" would release into "a"'s savepoint and lose its write while settling it.
    const marks = `"${schemas.marks}".marks`;
    await pool.query(`CREATE SCHEMA "${schemas.marks}"; CREATE TABLE ${marks} (run_id text)`);
    const bReady = Promise.withResolvers<void>();
    const action: BulkAction = {
      key: "mark",
      version: "1",
      authorize: async () => true,
      async mutate({ tx, runId }) {
        await tx.query(`INSERT INTO ${marks} (run_id) VALUES ($1)`, [runId]);
        if (runId !== "a") return "changed";
        await bReady.promise;
        return "unchanged";
      },
    };
    const bulk = createBulkOperations({
      store: postgresBulkOperationsStore(fromPg(pool), { schema: schemas.library }),
      resolveAction: () => action,
      enqueue: async () => undefined,
    }).forTenant("west");
    const one = sql`SELECT 'r1'::text AS record_id, NULL::text AS expected_version`;
    for (const runId of ["a", "b"]) {
      await bulk.snapshot({
        runId,
        actorId: "operator",
        action: "mark",
        version: "1",
        mode: "queue",
        selection: one,
        maxItems: 1,
      });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // A hand-written executor over one connection names it with a token of its own.
      const connection = Object.freeze({});
      let bQueried = false;
      const wrap = (onQuery: (text: string) => void = () => undefined) => ({
        [sqlSession]: connection,
        async query<R>(text: string, params: readonly unknown[]) {
          onQuery(text);
          const result = await client.query(text, [...params]);
          if (text.startsWith("RELEASE SAVEPOINT")) bReady.resolve();
          return { rows: result.rows as R[] };
        },
      });
      const a = bulk.inTransaction(wrap()).batch({ runId: "a", expectedDone: 0, batchSize: 1 });
      const b = bulk
        .inTransaction(
          wrap(() => {
            bQueried = true;
          }),
        )
        .batch({ runId: "b", expectedDone: 0, batchSize: 1 });
      // Unqueued, "b" queries within microtasks; still silent a macrotask later, it is queued.
      setImmediate(() => {
        if (!bQueried) bReady.resolve();
      });
      const results = await Promise.all([a, b]);
      await client.query("COMMIT");
      expect(results.map((result) => result.status)).toEqual(["done", "done"]);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    expect((await pool.query(`SELECT run_id FROM ${marks}`)).rows).toEqual([{ run_id: "b" }]);
    expect(await bulk.report({ runId: "b" })).toMatchObject({ changed: 1 });
  });
});
