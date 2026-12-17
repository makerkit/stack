import { describe, expect, it } from "vite-plus/test";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { validateExpansionInput } from "../../src/availability/validate-expansion.ts";
import { BookingError, expandSchedule } from "../../src/index.ts";
import type { ExpandScheduleInput, ExpandScheduleOptions } from "../../src/index.ts";

function request(): ExpandScheduleInput {
  return {
    schedule: { timeZone: "UTC", rules: [], overrides: [] },
    range: { from: "2026-01-12T00:00Z", to: "2026-01-13T00:00Z" },
  };
}

function rejectsWithoutOutput(
  input: ExpandScheduleInput,
  reason: string,
  options?: ExpandScheduleOptions,
): void {
  const sentinel = Symbol("no result");
  let output: unknown = sentinel;
  expect(() => {
    output = expandSchedule(input, options);
  }).toThrowError(
    expect.objectContaining({
      code: "VALIDATION_FAILED",
      retryable: false,
      details: { reason, value: expect.any(String) },
    }),
  );
  expect(output).toBe(sentinel);
}

describe("US010 bounded expansion (EC019; ADR-0002/0012/0017)", () => {
  it.each([
    [62, "2026-03-15T00:00:00.000Z", "2026-03-15T00:00:00.001Z"],
    [366, "2027-01-13T00:00:00.000Z", "2027-01-13T00:00:00.001Z"],
  ])("accepts exactly %i elapsed days, rejects one millisecond over", (days, exact, over) => {
    const input = request();
    input.range.to = exact;
    const options = days === 62 ? undefined : { maxRangeDays: days };
    expect(expandSchedule(input, options)).toEqual({ intervals: [] });
    input.range.to = over;
    rejectsWithoutOutput(input, "range_too_large", options);
  });

  it("measures elapsed days across DST and excludes local-date padding from the range cap", () => {
    const input = request();
    input.schedule.timeZone = "America/New_York";
    input.range = { from: "2026-11-01T04:00Z", to: "2026-11-02T05:00Z" };
    rejectsWithoutOutput(input, "range_too_large", { maxRangeDays: 1 });
    input.range.to = "2026-11-02T04:00Z";
    expect(expandSchedule(input, { maxRangeDays: 1 })).toEqual({ intervals: [] });
  });

  it("allows exactly 100,000 supplied intervals by default and rejects the next", () => {
    const input = request();
    // Inside the query: exercise the supplied-size cap before projecting sources.
    const intervals = Array.from({ length: 100_000 }, () => ({ start: "09:00", end: "10:00" }));
    input.schedule.overrides = [{ date: "2026-01-12", intervals }];
    expect(validateExpansionInput(input).limits.maxIntervals).toBe(100_000);
    intervals.push({ start: "10:00", end: "11:00" });
    rejectsWithoutOutput(input, "expansion_too_large");
  });

  it("caps combined weekly and nested override intervals inside query padding", () => {
    const input = request();
    input.schedule.rules = [{ weekday: 1, start: "09:00", end: "10:00" }];
    input.schedule.overrides = [
      { date: "2026-01-12", intervals: [{ start: "11:00", end: "12:00" }] },
      { date: "2026-01-13", intervals: [{ start: "13:00", end: "14:00" }] },
    ];
    expect(expandSchedule(input, { maxIntervals: 4 }).intervals).toHaveLength(1);
    rejectsWithoutOutput(input, "expansion_too_large", { maxIntervals: 2 });
  });

  it("caps override-date count independently of interval count, including closed dates", () => {
    const input = request();
    input.schedule.overrides = [
      { date: "2026-01-12", intervals: [] },
      { date: "2026-01-13", intervals: [] },
      { date: "2026-01-14", intervals: [] },
      { date: "2026-01-15", intervals: [] },
    ];
    input.range.to = "2026-01-14T00:00Z";
    expect(validateExpansionInput(input, { maxIntervals: 4 }).overrides).toHaveLength(4);
    input.schedule.overrides.push({ date: "2026-01-11", intervals: [] });
    rejectsWithoutOutput(input, "expansion_too_large", { maxIntervals: 4 });
  });

  it("preflights projection counts on padded dates without returning partial output", () => {
    const input = request();
    input.schedule.rules = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday: weekday as 1 | 2 | 3 | 4 | 5 | 6 | 7,
      start: "09:00",
      end: "10:00",
    }));
    input.range.to = "2026-01-19T00:00Z";
    // Jan 11 through Jan 20 inclusive: ten attempts, seven within the query.
    expect(expandScheduleMs(input, { maxIntervals: 10 }).sourceIntervals).toHaveLength(10);
    expect(expandSchedule(input, { maxIntervals: 10 }).intervals).toHaveLength(7);
    rejectsWithoutOutput(input, "expansion_too_large", { maxIntervals: 9 });
  });

  it.each(["02:00", "02:30"])(
    "counts dropped compatible projections starting at %s before the next retained source",
    (start) => {
      const input = request();
      input.schedule.timeZone = "America/New_York";
      input.schedule.rules = Array.from({ length: 6 }, () => ({ weekday: 7, start, end: "03:00" }));
      input.range = { from: "2026-03-08T05:00Z", to: "2026-03-09T04:00Z" };
      expect(expandSchedule(input, { maxIntervals: 6 })).toEqual({ intervals: [] });
      // Six collapsed sources still consume six attempts; the second Sunday adds six.
      input.range.to = "2026-03-15T08:00Z";
      expect(expandScheduleMs(input, { maxIntervals: 12 }).sourceIntervals).toHaveLength(6);
      rejectsWithoutOutput(input, "expansion_too_large", { maxIntervals: 11 });
    },
  );

  it.each(["maxRangeDays", "maxIntervals"] as const)("rejects invalid %s", (field) => {
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null]) {
      rejectsWithoutOutput(request(), "invalid_expansion_limit", {
        [field]: value,
      } as ExpandScheduleOptions);
    }
  });

  it.each([null, [], "limits", 1])("rejects malformed options %j synchronously", (options) => {
    expect(() => expandSchedule(request(), options as unknown as ExpandScheduleOptions)).toThrow(
      BookingError,
    );
    rejectsWithoutOutput(
      request(),
      "invalid_expansion_limit",
      options as unknown as ExpandScheduleOptions,
    );
  });
});
