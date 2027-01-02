import { PGlite } from "@electric-sql/pglite";
import {
  businessDays,
  createPostgresReport,
  createPostgresRollups,
  hourlyWindows,
  previousWindow,
  type Metric,
} from "@makerkit/reporting";
import { sql } from "@makerkit/stack-kit/sql";
import { fromPGlite } from "@makerkit/stack-kit/sql/pglite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

const db = new PGlite();
const executor = fromPGlite(db);
const range = { start: new Date("2026-02-01"), end: new Date("2026-03-01") };
const decimal = { precision: "decimal", missing: "null" } as const;
const money = { ...decimal, column: "amount" } as const;
const metrics = {
  count: { ...decimal, kind: "count" },
  distinct: { ...decimal, kind: "distinct", column: "person" },
  total: { ...money, kind: "sum" },
  totalOrZero: { ...money, kind: "sum", missing: "zero" },
  mean: { ...money, kind: "avg", scale: 3 },
  min: { ...money, kind: "min" },
  max: { ...money, kind: "max" },
  percentile: { ...money, kind: "percentile", quantile: 0.5 },
  rate: {
    kind: "ratio",
    numerator: "paid",
    denominator: "trials",
    precision: "number",
    missing: "zero",
  },
} as const satisfies Record<string, Metric>;
const source = sql`SELECT * FROM trials WHERE actor=${"staff"} AND allowed`;
const columns = { tenantId: "tenant", time: "at", id: "id" };
const options = {
  executor,
  tenantId: "one",
  source,
  columns,
  metrics,
  dimensions: { region: "region" },
};
const report = createPostgresReport(options);

beforeAll(async () => {
  await executor.query(
    `
    CREATE TABLE trials(tenant text, actor text, id text, at timestamptz,
      person text,region text, amount numeric,paid int,trials int, allowed boolean DEFAULT true,
      PRIMARY KEY(tenant,id));
    INSERT INTO trials (tenant,actor,id,at,person,region,amount,paid,trials) VALUES
      ('one','staff','a','2026-02-01','p','EU',0.1,1,2),
      ('one','staff','b','2026-02-15','p','EU',0.2,0,2),
      ('one','staff','c','2026-02-16','q','EU',null,null,2),
      ('one','staff','d','2026-02-17','r',null,null,0,0),
      ('one','staff','e','2026-03-01','s','EU',9,1,1),
      ('one','owner','f','2026-02-01','t','EU',10,1,1),
      ('two','staff','a','2026-02-01','p','EU',12,1,1);`,
    [],
  );
});
afterAll(() => db.close());

test("previous period uses full January only on request, business calendars and repeated hours remain distinct", () => {
  expect(previousWindow({ ...range, calendar: "month" }).end).toEqual(new Date("2026-01-29"));
  expect(previousWindow({ ...range, calendar: "month", comparison: "full" })).toEqual({
    start: new Date("2026-01-01"),
    end: new Date("2026-02-01"),
  });
  expect(
    businessDays({ start: "2026-02-01", end: "2026-02-06", holidays: ["2026-02-02"], limit: 3 }),
  ).toEqual(["2026-02-03", "2026-02-04", "2026-02-05"]);
  const hours = hourlyWindows({
    start: new Date("2026-11-01T05:00Z"),
    end: new Date("2026-11-01T06:30Z"),
    zone: "America/New_York",
    limit: 2,
  });
  expect(hours.map((h) => h.at)).toEqual(["2026-11-01T05:00:00.000Z", "2026-11-01T06:00:00.000Z"]);
  expect(hours[0]?.local).not.toEqual(hours[1]?.local);
  expect(hours[1]?.end).toEqual(new Date("2026-11-01T06:30Z"));
  expect(() => hourlyWindows({ ...range, zone: "UTC", limit: 10 })).toThrow();
});

test("PostgreSQL computes exact decimal sums, paired ratios, distinct people and discrete percentiles", async () => {
  const values = Object.fromEntries(
    await Promise.all(
      Object.keys(metrics).map(async (metric) => [
        metric,
        (await report.query({ ...range, metric }))[0]!.value,
      ]),
    ),
  );
  expect(values).toEqual({
    count: "4",
    distinct: "3",
    total: "0.3",
    totalOrZero: "0.3",
    mean: "0.150",
    min: "0.1",
    max: "0.2",
    percentile: "0.1",
    rate: 0.25,
  });
  const empty = { start: new Date("2026-01-01"), end: range.start };
  expect((await report.query({ ...empty, metric: "total" }))[0]?.value).toBeNull();
  expect((await report.query({ ...empty, metric: "totalOrZero" }))[0]?.value).toBe("0");
  const grouped = await report.query({ ...range, metric: "rate", dimension: "region" });
  expect(grouped[0]?.value).toBeNull();
  expect((await grouped[0]?.drillDown())?.ids).toEqual(["d"]);
  expect((await grouped[1]?.drillDown())?.ids).toEqual(["a", "b"]);
});

test("drill-down keeps original date bounds, group and non-null metric scope while rechecking permission", async () => {
  const input = { ...range, start: new Date(range.start), metric: "total", dimension: "region" };
  const cells = await report.query(input);
  input.start.setFullYear(2027);
  expect(cells.map((c) => [c.group, c.value])).toEqual([
    [null, null],
    ["EU", "0.3"],
  ]);
  const europe = cells[1]!;
  expect(await europe.drillDown({ limit: 1 })).toEqual({ ids: ["a"], next: "a" });
  expect(await europe.drillDown({ after: "a", limit: 1 })).toEqual({ ids: ["b"], next: null });
  await executor.query("UPDATE trials SET allowed=false WHERE tenant='one' AND id='a'", []);
  expect(await europe.drillDown()).toEqual({ ids: ["b"], next: null });
  await executor.query("UPDATE trials SET allowed=true WHERE tenant='one' AND id='a'", []);
});

test("oversized, unbound, or malformed queries fail before returning partial metrics", async () => {
  await expect(
    report.query({ ...range, metric: "count", dimension: "region", limit: 1 }),
  ).rejects.toMatchObject({ code: "TOO_MANY_BUCKETS" });
  await expect(report.query({ ...range, metric: "constructor" })).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  await expect(
    report.query({ ...range, metric: "count", dimension: "other" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(() =>
    createPostgresReport({
      ...options,
      metrics: { bad: { ...metrics.percentile, quantile: 1.01 } },
    }),
  ).toThrow();
});

test("incremental rollups replace both sides of a late correction and roll back checkpoint and cells together", async () => {
  const rollups = createPostgresRollups({ executor, schema: "Reports" });
  await rollups.migrate();
  const owner = { tenantId: "one", reportId: "trial-v1" };
  const read = { ...owner, labels: ["jan", "feb"] };
  const initial = {
    ...owner,
    expectedCheckpoint: 0,
    changes: [{ position: 1, before: null, after: "jan" }],
  };
  expect(await rollups.refresh(initial, async () => "0.3")).toEqual({
    status: "applied",
    checkpoint: 1,
    recomputed: 1,
  });
  expect((await rollups.refresh(initial, async () => "999")).status).toBe("stale");
  const correction = {
    ...owner,
    expectedCheckpoint: 1,
    changes: [
      { position: 2, before: "jan", after: "feb" },
      { position: 3, before: "feb", after: "feb" },
    ],
  };
  await expect(
    rollups.refresh(correction, async ({ label }) => {
      if (label === "feb") throw new Error("failed");
      return null;
    }),
  ).rejects.toThrow("failed");
  expect(await rollups.read(read)).toEqual({
    checkpoint: 1,
    rows: [{ label: "jan", value: "0.3" }],
  });
  await expect(
    executor.transaction(async (tx) => {
      await rollups.inTransaction(tx).refresh(correction, async () => "0");
      throw new Error("host rollback");
    }),
  ).rejects.toThrow("host rollback");
  expect(
    await rollups.refresh(correction, async ({ label }) => (label === "jan" ? null : "0.4")),
  ).toEqual({ status: "applied", checkpoint: 3, recomputed: 2 });
  expect(await rollups.read(read)).toEqual({
    checkpoint: 3,
    rows: [
      { label: "feb", value: "0.4" },
      { label: "jan", value: null },
    ],
  });
  expect(await rollups.read({ ...read, tenantId: "two" })).toEqual({ checkpoint: 0, rows: [] });
  await expect(
    rollups.refresh({ ...correction, expectedCheckpoint: 3 }, async () => null),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

test("a fraction beyond the exact safe range cannot round into an accepted number", async () => {
  const large = createPostgresReport({
    ...options,
    source: sql`SELECT tenant,id,at,9007199254740991.1::numeric AS amount FROM trials WHERE id='a'`,
    metrics: { total: { ...metrics.total, precision: "number" } },
  });
  await expect(large.query({ ...range, metric: "total" })).rejects.toMatchObject({
    code: "NUMERIC_OVERFLOW",
  });
});

test("mutable source parameters cannot change a reviewed drill-down", async () => {
  const since = new Date("2026-02-02");
  const fixed = createPostgresReport({
    ...options,
    source: sql`SELECT * FROM trials WHERE actor='staff' AND at>=${since}::timestamptz`,
  });
  const [cell] = await fixed.query({ ...range, metric: "total" });
  expect(cell?.value).toBe("0.2");
  since.setUTCMonth(8);
  expect((await cell?.drillDown())?.ids).toEqual(["b"]);
});
