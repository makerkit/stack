import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createLimits, windows } from "../../src/index.ts";
import { migrations, postgresLimitsStore } from "../../src/postgres.ts";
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

  test("the upgrade leaves incompatible holds and usage in the preview schema", async () => {
    const executor = fromPg(pool);
    const legacy = janitor.name("legacy_ids");
    const upgraded = janitor.name("upgraded_ids");
    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}"`, []);
      await tx.query(previewSchema, []);
      await tx.query(
        `INSERT INTO limits_reservation
        (tenant,meter,request_key,window_start,expires_at,reserved,kind,state)
        VALUES ('t','pages',repeat('a',256),now(),now()+interval '1 day',2,'reservation','held')`,
        [],
      );
    });
    const upgrade = () => executor.transaction((tx) => tx.query(upgradeSql(legacy, upgraded), []));
    await expect(upgrade()).rejects.toThrow(/request_key/);
    await pool.query(`UPDATE "${legacy}".limits_reservation SET request_key = 'ok';
      INSERT INTO "${legacy}".limits_settled_usage VALUES ('t', 'pages' || chr(127), now(), 1)`);
    await expect(upgrade()).rejects.toThrow(/meter/);
    expect((await pool.query(`SELECT state FROM "${legacy}".limits_reservation`)).rows).toEqual([
      { state: "held" },
    ]);
  });

  test("moves the preview tables into the schema migration 1 creates and keeps their rows", async () => {
    const executor = fromPg(pool);
    const legacy = janitor.name("limits_legacy");
    const upgraded = janitor.name("limits_upgraded");
    const fresh = janitor.name("limits_fresh");

    await executor.transaction(async (tx) => {
      await tx.query(`CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}"`, []);
      await tx.query(previewSchema, []);
      await tx.query(
        `INSERT INTO limits_reservation
           (tenant, meter, request_key, window_start, expires_at, reserved, kind, state, actual)
         VALUES ('acme', 'pages', 'held', '2026-01-01Z', '2099-01-01Z', 3, 'reservation', 'held', NULL),
                ('acme', 'pages', 'charge', '2026-01-01Z', '2026-01-02Z', 2, 'charge', 'settled', 2);
         INSERT INTO limits_settled_usage VALUES ('acme', 'pages', '2026-01-01Z', 2)`,
        [],
      );
    });

    await executor.transaction((tx) => tx.query(upgradeSql(legacy, upgraded), []));
    // Idempotent: a second run finds nothing left to move.
    await executor.transaction((tx) => tx.query(upgradeSql(legacy, upgraded), []));
    await expect(
      migrate({ executor, migrations, schema: upgraded, baseline: 1 }),
    ).resolves.toBeDefined();
    await migrate({ executor, migrations, schema: fresh });

    const expected = await describeSchema(executor, fresh);
    expect(await describeSchema(executor, upgraded)).toEqual(expected);
    const { rows } = await executor.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM pg_catalog.pg_class WHERE relnamespace = $1::regnamespace`,
      [legacy],
    );
    expect(rows[0]?.count).toBe("0");

    const pages = createLimits({
      allowances: [{ source: "plan", limits: { pages: 10 } }],
      store: postgresLimitsStore(executor, { schema: upgraded }),
      meters: { pages: { window: windows.calendarMonth("UTC") } },
      clock: { now: () => new Date("2026-01-15T00:00:00Z") },
    })
      .forTenant("acme")
      .meter("pages");
    expect((await pages.availability()).used).toBe(5);
    await expect(pages.settle({ key: "held", quantity: 4 })).resolves.toEqual({
      status: "settled",
    });
    await expect(pages.record({ key: "charge", quantity: 2 })).resolves.toMatchObject({
      status: "duplicate",
    });
    expect((await pages.availability()).used).toBe(6);
  });
});
