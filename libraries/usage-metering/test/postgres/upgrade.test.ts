import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createUsageMeter } from "../../src/index.ts";
import { migrations, postgresUsageStore } from "../../src/postgres.ts";
import { previewSchema } from "../fixtures/preview-schema.ts";
import {
  databaseUrl,
  describeSchema,
  describeWithDatabase,
  SchemaJanitor,
  upgradeSql,
} from "./environment.ts";

describeWithDatabase("upgrading a 0.1 preview install", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  });

  afterAll(async () => {
    await janitor.drop(fromPg(pool));
    await pool.end();
  });

  test("moves the preview ledger into the migrated schema with its rollups and triggers", async () => {
    const executor = fromPg(pool);
    const legacy = janitor.name("meter_legacy");
    const upgraded = janitor.name("meter_upgraded");
    const fresh = janitor.name("meter_fresh");

    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}"`, []);
      await tx.query(previewSchema, []);
      await tx.query(
        `INSERT INTO makerkit_usage_event (tenant_id, meter, idempotency_key, quantity, occurred_at)
         VALUES ('acme', 'api', 'job/1', 7, '2026-11-02T10:00:00Z')`,
        [],
      );
    });

    await executor.transaction((tx) => tx.query(upgradeSql(legacy, upgraded), []));
    // Idempotent: a second run finds nothing left to move.
    await executor.transaction((tx) => tx.query(upgradeSql(legacy, upgraded), []));
    const result = await migrate({ executor, migrations, schema: upgraded, baseline: 1 });
    expect(result).toMatchObject({ version: 1, applied: [] });
    await migrate({ executor, migrations, schema: fresh });

    const expected = await describeSchema(executor, fresh);
    expect(expected.filter(({ kind }) => kind === "trigger")).toHaveLength(2);
    expect(await describeSchema(executor, upgraded)).toEqual(expected);
    const { rows } = await executor.query<{ count: string }>(
      `SELECT (SELECT count(*) FROM pg_catalog.pg_class WHERE relnamespace = $1::regnamespace)
            + (SELECT count(*) FROM pg_catalog.pg_proc WHERE pronamespace = $1::regnamespace)
              AS count`,
      [legacy],
    );
    expect(String(rows[0]?.count)).toBe("0");

    const usage = createUsageMeter({
      store: postgresUsageStore(executor, { schema: upgraded }),
    }).forTenant("acme");
    await expect(
      usage.record({ meter: "api", key: "fix/1", adjustmentOf: "job/1", quantity: -2n }),
    ).resolves.toEqual({ status: "recorded" });
    await expect(
      usage.totals({
        meter: "api",
        from: "2026-11-01T00:00:00Z",
        to: "2026-11-03T00:00:00Z",
        groupBy: "day",
      }),
    ).resolves.toEqual([
      { day: "2026-11-01T00:00:00.000Z", quantity: 0n, events: 0n },
      { day: "2026-11-02T00:00:00.000Z", quantity: 5n, events: 2n },
    ]);
    await expect(executor.query(`DELETE FROM "${upgraded}".event`, [])).rejects.toMatchObject({
      code: "23514",
    });
  });
});
