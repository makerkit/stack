# MakerKit Reporting

![MakerKit Reporting · @makerkit/reporting](../../docs/artwork/reporting/reporting-wide.svg)

A sales team closed one deal in January and two in March. February belongs on
the chart with zero revenue and no average closing time. Reporting fills those
gaps and weights each month's average by its number of deals.

Use it with grouped SQL results, a warehouse extract or a small in-memory dataset.
The only runtime dependency is `@makerkit/stack-kit`. You choose the database,
permissions, time zone, chart library and missing-value policy.

## Try the example

**Source preview.** From a Stack checkout containing `libraries/reporting`, use
Node.js 24.11 or later in the 24.x line and the pnpm version in the root manifest.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/reporting...' build
node libraries/reporting/examples/pipeline.ts
```

The [pipeline example](examples/pipeline.ts) checks the monthly results and
prints a quarterly average of 20 days. It keeps amounts in integer cents.

To try the preview in a separate app, pack both packages after the build.

```sh
packages=$(mktemp -d)
pnpm --dir libraries/stack-kit pack --pack-destination "$packages"
pnpm --dir libraries/reporting pack --pack-destination "$packages"
```

In the same shell, switch to the app's package directory and run
`npm install "$packages"/*.tgz`. There are no migrations or generated clients.

## Chart a support team's response time

Ask the database for the average response time and the count of **non-null
response times** per day. Each row represents one bucket of one series. A
ticket without a response contributes no weight.

```ts
import { bucketDays, summarizeSeries } from "@makerkit/reporting";

const buckets = bucketDays({
  start: "2026-03-01",
  end: "2026-03-04",
  bucket: "day",
  limit: 31,
});
const response = summarizeSeries({
  buckets,
  aggregate: "avg",
  rows: [
    { at: "2026-03-01", value: 15, weight: 3 },
    { at: "2026-03-03", value: 35, weight: 1 },
  ],
});

const chart = {
  bucket: "day",
  buckets,
  series: [{ id: "response", label: "Minutes to first reply", ...response }],
} as const;
// response.values is [15, null, 35]. The four replies averaged 20 minutes.
```

Pass this shape to a MakerKit UI metric chart or build your own table from
`buckets` and `values`. Call `summarizeSeries` once per line.

| Aggregate | Input per bucket                                          | Empty bucket | Total                                         |
| --------- | --------------------------------------------------------- | ------------ | --------------------------------------------- |
| `count`   | Nonnegative integer                                       | 0            | Sum of counts                                 |
| `sum`     | Finite signed number                                      | 0            | Sum of values                                 |
| `avg`     | Mean and positive integer weight, or `null` with weight 0 | `null`       | Weighted mean, or `null` without observations |

Whole-number products accumulate as `bigint` before division. Fractional
parts use compensated floating-point summation. Results are JavaScript numbers. Values, returned totals and the total number of observations must
fit within ±`Number.MAX_SAFE_INTEGER`. For exact money or decimal arithmetic,
aggregate in the database and preserve the result with `alignSeries`.

## Keep custom labels and exact values

`alignSeries` accepts any ordered list of unique labels, including fiscal
periods. Each missing position receives the supplied value. Explicit `null`
values stay `null`. Objects are passed through by reference.

```ts
import { alignSeries } from "@makerkit/reporting";

const cents = alignSeries({
  buckets: ["P01", "P02", "P03"],
  rows: [
    { at: "P03", value: 9_007_199_254_740_993n },
    { at: "P01", value: 10n },
  ],
  missing: 0n,
});
const total = cents.reduce((sum, value) => sum + value, 0n);
```

Convert large integers to strings before JSON transport. Both series functions
reject duplicate cells and unknown labels. Labels follow Stack's ID rules,
including a 255 UTF-16 code unit limit.

## Choose a period

- `bucketDays` returns the first day of every day, week, month, quarter or year
  intersecting the range. Start is inclusive and end is exclusive. The first
  label may precede the range. Filter rows using the original endpoints.
- `bucketStart` and `nextBucket` take `{ date, bucket, weekStart? }` and return
  fresh UTC midnight dates for the current and following bucket. Weeks begin
  on Monday by default. Sunday is 0 and Saturday is 6.
- Supply real `YYYY-MM-DD` dates or UTC-midnight `Date` objects for ranges.
  Single-date bucketing also accepts instants as `Date` objects. Calendar years
  range from 0001 through 9999. For local days, project the reporting calendar
  into date labels and use the same zone for SQL grouping and filter bounds.
  Compute local midnights separately across daylight saving changes.
- `previousWindow` returns the same number of days immediately before a range.
  Pass `calendar` to move the start back one week, month, quarter or year,
  clamping the day to the shorter month. The comparison covers the same number
  of elapsed days, capped at the original start.
- `rollupWindow` includes today and the earlier of the last persisted UTC day
  and the lookback day, clipped to your retention period. Pass `lastDay: null`
  for a backfill. The host persists results and tracks progress.

```ts
import { previousWindow, rollupWindow } from "@makerkit/reporting";

const prior = previousWindow({
  start: "2026-03-01",
  end: "2026-03-11",
  calendar: "month",
});
// February 1 through 10, inclusive.

const recompute = rollupWindow({
  now: new Date("2026-03-11T12:00:00Z"),
  lastDay: "2026-03-05",
  retentionDays: 30,
  lookbackDays: 2,
});
// March 5 through 11, inclusive.
```

## Enforce bounds before querying

Pick a server-side `limit` before reading rows. `bucketDays` refuses ranges
exceeding it. The hard ceiling `MAX_BUCKETS` is 10,000 per series, and also
bounds retention days. Separately limit the number of lines and rows in SQL.
Aligning a series takes linear time and space in the number of labels and cells.

Apply tenant scope, read permissions and [Views](../views/README.md) filters
before grouping. A total over the visible lines can differ from a report-wide
total if the query limits groups. Read the latter from the full authorized
selection. Use one database snapshot when totals and rows must agree.

Use `isReportingError(error, "TOO_MANY_BUCKETS")` to offer a coarser bucket.
`INVALID_INPUT` identifies malformed input with a path and reason.
`NUMERIC_OVERFLOW` indicates a value, total or sample count outside the
supported number range. The functions are deterministic and accept explicit
dates. They have no scheduler, database adapter, clock or testing service.
