import { expect, test } from "vite-plus/test";
import {
  alignSeries,
  summarizeSeries,
  isReportingError,
  MAX_BUCKETS,
  type SummaryInput,
} from "@makerkit/reporting";

const buckets = ["May", "June", "July"];

test("keeps a host-defined bucket order, exact values and explicit gaps", () => {
  const rows = [
    { at: "July", value: 9007199254740993n },
    { at: "May", value: null },
  ];
  expect(alignSeries({ buckets, rows, missing: 0n })).toEqual([null, 0n, 9007199254740993n]);
  expect(
    alignSeries({
      buckets: ["__proto__", "toString"],
      rows: [{ at: "toString", value: "available" }],
      missing: null,
    }),
  ).toEqual([null, "available"]);
  expect(alignSeries({ buckets: [], rows: [], missing: null })).toEqual([]);
});

test("rejects duplicate and unknown cells instead of corrupting a total", () => {
  const row = { at: "June", value: 3 };
  for (const input of [
    { buckets, rows: [row, row] },
    { buckets: [...buckets, "June"], rows: [row] },
    { buckets, rows: [{ at: "April", value: 0 }] },
    { buckets, rows: [{ at: "May" }] },
    { buckets, rows: [null] },
    { buckets: Array.from({ length: 5 }), rows: [] },
  ]) {
    expect(() => summarizeSeries({ ...input, aggregate: "count" } as SummaryInput)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  }
  expect(() =>
    alignSeries({
      buckets: Array.from({ length: MAX_BUCKETS + 1 }, () => "x"),
      rows: [],
      missing: null,
    }),
  ).toThrow(expect.objectContaining({ code: "TOO_MANY_BUCKETS" }));
});

test("counts rows and combines signed totals even when a month is empty", () => {
  expect(
    summarizeSeries({ buckets, aggregate: "count", rows: [{ at: "June", value: 7 }] }),
  ).toEqual({ values: [0, 7, 0], total: 7 });
  expect(
    summarizeSeries({
      buckets,
      aggregate: "sum",
      rows: [
        { at: "July", value: -2.5 },
        { at: "May", value: 19 },
      ],
    }),
  ).toEqual({ values: [19, 0, -2.5], total: 16.5 });
  const rows = [1e15, 0.03125, -1e15].map((value, i) => ({ at: buckets[i]!, value }));
  expect(summarizeSeries({ buckets, aggregate: "sum", rows }).total).toBe(0.03125);
});

test("combines means by non-null observation count, including null-only groups", () => {
  const rows = [
    { at: "July", value: 25, weight: 2 },
    { at: "June", value: null, weight: 0 },
    { at: "May", value: 10, weight: 1 },
  ];
  expect(summarizeSeries({ buckets, aggregate: "avg", rows })).toEqual({
    values: [10, null, 25],
    total: 20,
  });
  expect(summarizeSeries({ buckets, aggregate: "avg", rows: [] })).toEqual({
    values: [null, null, null],
    total: null,
  });
});

test("refuses malformed numbers and inconsistent weights", () => {
  for (const row of [
    { value: 1, weight: 0 },
    { value: null, weight: 1 },
    { value: NaN, weight: 2 },
    { value: 1, weight: -1 },
    { value: 1, weight: 0.2 },
    { value: 1 },
    { value: "1", weight: 2 },
  ]) {
    expect(() =>
      summarizeSeries({ buckets, aggregate: "avg", rows: [{ at: "May", ...row }] } as SummaryInput),
    ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  }
  for (const value of [0.1, -1, NaN, Infinity]) {
    expect(() =>
      summarizeSeries({ buckets, aggregate: "count", rows: [{ at: "May", value }] }),
    ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  }
});

test("refuses unsafe totals and observation counts", () => {
  const rows = [
    { at: "May", value: Number.MAX_SAFE_INTEGER },
    { at: "July", value: 1 },
  ];
  expect(() => summarizeSeries({ buckets, aggregate: "sum", rows })).toThrow(
    expect.objectContaining({ code: "NUMERIC_OVERFLOW" }),
  );
  expect(() =>
    summarizeSeries({
      buckets,
      aggregate: "avg",
      rows: rows.map(({ at, value }) => ({ at, value: 1, weight: value })),
    }),
  ).toThrow(expect.objectContaining({ code: "NUMERIC_OVERFLOW" }));
});

test("never copies an unexpected label into a refusal", () => {
  try {
    alignSeries({ buckets, rows: [{ at: "Private customer", value: 3 }], missing: 0 });
    expect.unreachable();
  } catch (error) {
    expect(isReportingError(error, "INVALID_INPUT")).toBe(true);
    expect(JSON.stringify(error)).not.toContain("Private customer");
  }
});

test("keeps low-order digits when large weighted components cancel", () => {
  const value = Number.MAX_SAFE_INTEGER;
  for (const weight of [3, 5, Math.floor(value / 2)]) {
    const rows = [
      { at: "May", value, weight },
      { at: "June", value: 1 - value, weight },
    ];
    expect(summarizeSeries({ buckets, aggregate: "avg", rows }).total).toBe(0.5);
    expect(summarizeSeries({ buckets, aggregate: "avg", rows: rows.slice(0, 1) }).total).toBe(
      value,
    );
    expect(
      summarizeSeries({
        buckets,
        aggregate: "avg",
        rows: [...rows, { at: "July", value: 0.5, weight: 1 }],
      }).total,
    ).toBe(0.5);
  }
});

test("refuses fractional overflow before rounding to the nearest safe integer", () => {
  for (const sign of [-1, 1]) {
    const combine = (delta: number) =>
      summarizeSeries({
        buckets,
        aggregate: "sum",
        rows: [
          { at: "May", value: sign * Number.MAX_SAFE_INTEGER },
          { at: "June", value: sign * delta },
        ],
      });
    expect(() => combine(0.25)).toThrow(expect.objectContaining({ code: "NUMERIC_OVERFLOW" }));
    expect(combine(-0.25).total).toBe(sign * Number.MAX_SAFE_INTEGER);
  }
});

test("preserves a lone bucket's mean without a multiply and divide round trip", () => {
  const result = summarizeSeries({
    buckets,
    aggregate: "avg",
    rows: [{ at: "July", value: 0.1, weight: 3 }],
  });
  expect(result.total).toBe(0.1);
});
