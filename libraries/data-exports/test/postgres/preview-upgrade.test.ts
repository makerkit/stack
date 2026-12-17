import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createDataExports } from "../../src/index.ts";
import { migrations, postgresDataExportsStore } from "../../src/postgres.ts";
import { databaseUrl, describeWithDatabase, uniqueSchema } from "./environment.ts";
import { previewSchema } from "./fixtures/preview-schema.ts";
import { catalog, upgradeSql } from "./fixtures/upgrade.ts";

describeWithDatabase("preview upgrade", () => {
  const legacy = uniqueSchema("preview_public");
  const target = uniqueSchema();
  const fresh = uniqueSchema();
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    for (const schema of [legacy, target, fresh]) {
      await pool?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
    await pool?.end();
  });

  test("the upgrade moves a preview install into the schema and baselines it", async () => {
    // A stand-in for `public`, so the test never touches objects outside its own schemas.
    await pool.query(`CREATE SCHEMA "${legacy}"; SET search_path TO "${legacy}"; ${previewSchema}`);
    await pool.query(
      `INSERT INTO "${legacy}".makerkit_export_run (tenant_id,id,actor_id,snapshot,columns,expires_at)
       VALUES ('tenant','kept','operator','s','["A"]',now() + interval '1 hour')`,
    );
    await pool.query(
      `INSERT INTO "${legacy}".makerkit_export_part VALUES ('tenant','kept',0,'"A"' || chr(13) || chr(10))`,
    );
    const sql = upgradeSql().replaceAll("public.", `${legacy}.`).replaceAll("data_exports", target);

    // The upgrade is idempotent: a second run changes nothing.
    await pool.query("RESET search_path");
    await pool.query(sql);
    await pool.query(sql);
    const executor = fromPg(pool);
    const result = await migrate({ executor, migrations, schema: target, baseline: 1 });
    expect(result.baselined.map((migration) => migration.version)).toEqual([1]);
    await migrate({ executor, migrations, schema: fresh });

    const upgraded = await catalog(executor, target);
    expect(upgraded).toEqual(await catalog(executor, fresh));
    expect(JSON.stringify(upgraded)).not.toMatch(/makerkit/i);
    expect(
      (
        await pool.query(
          `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=$1::regnamespace`,
          [legacy],
        )
      ).rows[0].n,
    ).toBe(0);

    // Smoke: the preview run is readable and new requests work.
    const exports = createDataExports({
      store: postgresDataExportsStore(executor, { schema: target }),
      authorize: async () => true,
      readPage: async () => ({ rows: [["1"]], next: null }),
    }).forTenant("tenant");
    expect(await exports.status({ id: "kept", actorId: "operator" })).toMatchObject({
      status: "queued",
      rows: 0,
    });
    expect(await exports.advance({ id: "kept" })).toEqual({ status: "done" });
    const csv = await new Response(
      await exports.downloadStream({ id: "kept", actorId: "operator" }),
    ).text();
    expect(csv).toBe('"A"\r\n"1"\r\n');
  });
});
