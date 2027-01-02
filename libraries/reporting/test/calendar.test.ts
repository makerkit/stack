import { expect, test } from "vite-plus/test";
import {
  bucketDays,
  bucketStart,
  isReportingError,
  MAX_BUCKETS,
  nextBucket,
  previousWindow,
  rollupWindow,
  type BucketDaysInput,
} from "@makerkit/reporting";

const range: BucketDaysInput = { start: "2024-02-29", end: "2024-03-04", bucket: "day", limit: 4 };

test("uses half-open civil days and preserves inputs", () => {
  const start = new Date(range.start);
  const end = new Date(range.end);
  expect(bucketDays({ ...range, start, end })).toEqual([
    "2024-02-29",
    "2024-03-01",
    "2024-03-02",
    "2024-03-03",
  ]);
  expect(start).toEqual(new Date(range.start));
  expect(end).toEqual(new Date(range.end));
  expect(bucketDays({ ...range, bucket: "month" })).toEqual(["2024-02-01", "2024-03-01"]);
  expect(bucketDays({ ...range, bucket: "week" })).toEqual(["2024-02-26"]);
  expect(bucketDays({ ...range, bucket: "week", weekStart: 0 })).toEqual([
    "2024-02-25",
    "2024-03-03",
  ]);
});

test("labels a partial first bucket without including the next quarter or year", () => {
  const window = { start: "2024-12-31", end: "2025-04-01", limit: 2 };
  expect(bucketDays({ ...window, bucket: "quarter" })).toEqual(["2024-10-01", "2025-01-01"]);
  expect(bucketDays({ ...window, bucket: "year" })).toEqual(["2024-01-01", "2025-01-01"]);
  expect(nextBucket({ date: "2024-12-31", bucket: "month" })).toEqual(new Date("2025-01-01"));
});

test("accepts pre-100 dates without silently adding nineteen centuries", () => {
  expect(bucketDays({ start: "0099-12-31", end: "0100-01-02", bucket: "day", limit: 2 })).toEqual([
    "0099-12-31",
    "0100-01-01",
  ]);
  expect(() => bucketStart({ date: "0001-01-01", bucket: "week", weekStart: 0 })).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
  expect(() => nextBucket({ date: "9999-12-31", bucket: "day" })).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
});

test("keeps the clock explicit across a DST change", () => {
  const now = new Date("2026-03-08T23:30:00-04:00");
  expect(bucketStart({ date: now, bucket: "day" })).toEqual(new Date("2026-03-09"));
  expect(bucketDays({ start: "2026-03-07", end: "2026-03-10", bucket: "day", limit: 3 })).toEqual([
    "2026-03-07",
    "2026-03-08",
    "2026-03-09",
  ]);
  expect(now.toISOString()).toBe("2026-03-09T03:30:00.000Z");
});

test("refuses an oversized range in full, including partial weeks", () => {
  const tooLong = { ...range, start: "0001-01-01", end: "9999-12-31", limit: MAX_BUCKETS };
  expect(() => bucketDays(tooLong)).toThrow(expect.objectContaining({ code: "TOO_MANY_BUCKETS" }));
  expect(() => bucketDays({ ...range, bucket: "week", weekStart: 0, limit: 1 })).toThrow(
    expect.objectContaining({ code: "TOO_MANY_BUCKETS" }),
  );
});

test("rejects unrepresentable dates, unknown units, and nonpositive or unsafe limits", () => {
  for (const update of [
    { start: "2026-02-29" },
    { start: "2024-02-30" },
    { start: new Date(NaN) },
    { end: new Date("2026-03-10T02:30:00Z") },
    { start: "2024-03-05" },
    { end: range.start },
    { weekStart: 7 },
    { weekStart: null },
    { weekStart: 1.5 },
    { bucket: "constructor" },
    { bucket: "" },
    { limit: 0 },
    { limit: Infinity },
    { limit: MAX_BUCKETS + 1 },
    { limit: 1.5 },
  ]) {
    expect(() => bucketDays({ ...range, ...update } as BucketDaysInput)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  }
  expect(() => previousWindow({ ...range, calendar: "day" as "week" })).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
});

test("keeps equal-day comparisons separate from calendar comparisons", () => {
  const current = { start: "2024-03-01", end: "2024-04-01" };
  expect(previousWindow(current)).toEqual({
    start: new Date("2024-01-30"),
    end: new Date("2024-03-01"),
  });
  expect(previousWindow({ ...current, calendar: "month" })).toEqual({
    start: new Date("2024-02-01"),
    end: new Date("2024-03-01"),
  });
  expect(previousWindow({ ...current, end: "2024-03-03", calendar: "month" })).toEqual({
    start: new Date("2024-02-01"),
    end: new Date("2024-02-03"),
  });
  expect(previousWindow({ start: "2024-02-29", end: "2024-03-01", calendar: "year" })).toEqual({
    start: new Date("2023-02-28"),
    end: new Date("2023-03-01"),
  });
});

test("recomputes retained UTC days after a missed job or late arrival", () => {
  const opts = { now: new Date("2024-03-02T18:00:00Z"), retentionDays: 7, lookbackDays: 2 };
  for (const [lastDay, start] of [
    [null, "2024-02-25"],
    ["2024-01-31", "2024-02-25"],
    ["2024-02-27", "2024-02-27"],
    ["2024-03-02", "2024-02-29"],
  ] as const) {
    expect(rollupWindow({ ...opts, lastDay })).toEqual({
      start: new Date(start),
      end: new Date("2024-03-03"),
    });
  }
  expect(rollupWindow({ ...opts, lastDay: "2024-03-02", lookbackDays: 99 }).start).toEqual(
    new Date("2024-02-25"),
  );
  for (const update of [
    { lastDay: "2024-02-30" },
    { retentionDays: 0 },
    { retentionDays: MAX_BUCKETS + 1 },
    { lookbackDays: -1 },
  ]) {
    expect(() => rollupWindow({ ...opts, lastDay: null, ...update })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  }
});

test("normalizes malformed option objects into a typed refusal without leaking input", () => {
  const calls = [bucketStart, nextBucket, bucketDays, previousWindow, rollupWindow];
  for (const call of calls) {
    try {
      call(null as never);
      expect.unreachable();
    } catch (error) {
      expect(isReportingError(error, "INVALID_INPUT")).toBe(true);
    }
  }
});
