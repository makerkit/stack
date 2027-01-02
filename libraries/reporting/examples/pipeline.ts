import { deepStrictEqual, strictEqual } from "node:assert";
import { alignSeries, bucketDays, previousWindow, summarizeSeries } from "@makerkit/reporting";

// Synthetic rows from a grouped query over one authorized pipeline.
// The host chose UTC for closed_at and grouped by month in that same zone.
const range = { start: "2026-01-01", end: "2026-04-01" };
const buckets = bucketDays({ ...range, bucket: "month", limit: 3 });
const won = [
  { at: "2026-03-01", cents: 5_500_000n, deals: 2, meanDays: 25 },
  { at: "2026-01-01", cents: 4_000_010n, deals: 1, meanDays: 10 },
];
const amounts = alignSeries({
  buckets,
  rows: won.map(({ at, cents }) => ({ at, value: cents })),
  missing: 0n,
});
const cycle = summarizeSeries({
  buckets,
  aggregate: "avg",
  rows: won.map(({ at, meanDays, deals }) => ({ at, value: meanDays, weight: deals })),
});
deepStrictEqual(amounts, [4_000_010n, 0n, 5_500_000n]);
deepStrictEqual(cycle.values, [10, null, 25]);
strictEqual(cycle.total, 20);

const previous = previousWindow({ ...range, calendar: "quarter" });
strictEqual(previous.start.toISOString().slice(0, 10), "2025-10-01");
console.table(buckets.map((month, i) => ({ month, cents: amounts[i], meanDays: cycle.values[i] })));
console.log("Average time to close in days", cycle.total);
