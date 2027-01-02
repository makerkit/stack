import { describe, test, expect, beforeAll, afterAll } from "vite-plus/test";
import pg from "pg";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { migrate } from "@makerkit/stack-kit/sql";
import { migrations, compileSegment, postgresSegments } from "@makerkit/segments";

const connectionString = process.env.STACK_TEST_DATABASE_URL;
if (!connectionString && process.env.CI)
  throw new Error("A disposable STACK_TEST_DATABASE_URL is required.");
describe.skipIf(!connectionString)("projection concurrency", () => {
  const pool = new pg.Pool({ connectionString, max: 4 });
  const executor = fromPg(pool);
  const schema = "segment_" + crypto.randomUUID().replaceAll("-", "");
  const segment = compileSegment({
    tenantId: "workspace",
    id: "subscribers",
    revision: 1,
    include: ["one", "two"],
  });
  const service = postgresSegments({
    executor,
    segment,
    schema,
    load: async (_, subjectId) => ({
      sourceVersion: 1,
      candidate: { subjectId, tenantId: "workspace", record: {}, events: [] },
    }),
    enqueue: async (tx, event) => {
      await tx.query(`insert into "${schema}".queue values ($1)`, [event.key]);
    },
  });
  const now = new Date("2027-01-01T00:00:00Z");
  beforeAll(async () => {
    await migrate({ executor, migrations, schema });
    await pool.query(`create table "${schema}".queue (id text primary key)`);
  });
  afterAll(async () => {
    try {
      await pool.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await pool.end();
    }
  });
  test("two simultaneous refreshes of a missing member enqueue once", async () => {
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = executor.transaction(async (tx) => {
      const status = await service.inTransaction(tx).refresh("one", now, "live");
      ready.resolve();
      await release.promise;
      return status;
    });
    await Promise.race([ready.promise, first]);
    const second = service.refresh("one", now, "live");
    try {
      const deadline = Date.now() + 5000;
      for (;;) {
        const { rows } = await pool.query(
          "select 1 from pg_locks where locktype='advisory' and database=(select oid from pg_database where datname=current_database()) and not granted",
        );
        if (rows.length) break;
        if (Date.now() > deadline) throw Error("Expected a blocked refresh");
      }
    } finally {
      release.resolve();
    }
    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.change)).toHaveLength(1);
    expect((await pool.query(`select * from "${schema}".queue`)).rowCount).toBe(1);
  });
  test("the enclosing write owns both membership and workflow trigger", async () => {
    await expect(
      executor.transaction(async (tx) => {
        await service.inTransaction(tx).refresh("two", now, "live");
        throw Error("discard");
      }),
    ).rejects.toThrow("discard");
    expect(await service.get("two")).toBeNull();
    expect((await service.refresh("two", now, "live")).change?.transition).toBe("entered");
  });
});
