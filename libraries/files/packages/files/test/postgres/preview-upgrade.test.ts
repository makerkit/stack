import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { describeFile } from "../../src/browser.ts";
import { createFiles } from "../../src/index.ts";
import { migrations, postgresFilesStore } from "../../src/postgres.ts";
import { memoryStorage } from "../../src/testing.ts";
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
    const declaration = await describeFile(new File(["alpha"], "kept.csv"));
    const kept = {
      id: "kept",
      scope: { tenantId: "north", actorId: "alice" },
      requestKey: "kept-request",
      objectKey: "makerkit-files/kept",
      declaration,
      partSize: 5 * 1024 ** 2,
      expiresAt: Date.now() + 3_600_000,
      revision: 3,
      state: "ready",
      uploadId: "upload",
      identity: { id: "kept", etag: '"e"', size: 5, sha256: declaration.sha256 },
      owner: null,
    };
    await pool.query(
      `INSERT INTO "${legacy}".makerkit_file
         (tenant_id, id, actor_id, request_key, revision, state, expires_at, record)
       VALUES ('north', 'kept', 'alice', 'kept-request', 3, 'ready', $1, $2)`,
      [kept.expiresAt, JSON.stringify(kept)],
    );
    const sql = upgradeSql()
      .replaceAll("public.", `${legacy}.`)
      .replaceAll(/\bfiles\b/gu, target);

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
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM pg_class WHERE relnamespace=$1::regnamespace`,
      [legacy],
    );
    expect(rows[0].n).toBe(0);

    // Smoke: the preview record replays and a new upload runs through verification.
    const storage = memoryStorage();
    const service = createFiles({
      store: postgresFilesStore(executor, { schema: target }),
      storage,
      authorize: async () => true,
      policy: {
        admit: async () => ({ partSize: 5 * 1024 ** 2, uploadLifetimeMs: 3_600_000 }),
        unclaimedLifetimeMs: 3_600_000,
      },
    });
    const files = service.forTenant("north");
    expect(await files.complete({ actorId: "alice", id: "kept" })).toEqual({
      status: "ready",
      identity: kept.identity,
    });
    const session = await files.start({ actorId: "alice", requestKey: "new", declaration });
    const access = { actorId: "alice", id: session.id };
    const part = await files.signPart({ ...access, number: 1, sha256: declaration.sha256 });
    storage.put(part.url, new TextEncoder().encode("alpha"));
    expect(await files.complete(access)).toEqual({ status: "verifying" });
    expect(await service.verifyNext()).toMatchObject({ status: "verified", id: session.id });
  });

  test("the upgrade raises when it finds neither the preview table nor the upgraded one", async () => {
    // The preview table lives outside the schema the SQL names, so the block finds nothing.
    // The transaction is rolled back, so the target schema it creates never persists.
    const sql = upgradeSql()
      .replaceAll("public.", `${uniqueSchema("preview_public")}.`)
      .replaceAll(/\bfiles\b/gu, uniqueSchema());
    const client = await pool.connect();
    try {
      await expect(client.query(`BEGIN; ${sql}`)).rejects.toThrow(
        /Found neither .*makerkit_file nor .*\.file/,
      );
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
