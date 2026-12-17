import { describe, expect, it } from "vite-plus/test";
import { validateExpansionInput } from "../../src/availability/validate-expansion.ts";
import { BookingError } from "../../src/errors.ts";

type Input = Parameters<typeof validateExpansionInput>[0];
type Options = Parameters<typeof validateExpansionInput>[1];

function sparse(length: number): unknown[] {
  const result: unknown[] = [];
  result.length = length;
  return result;
}

function input(): Input {
  return {
    schedule: {
      timeZone: "UTC",
      rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
      overrides: [{ date: "2026-12-01", intervals: [{ start: "00:00", end: "24:00" }] }],
    },
    range: { from: "2026-12-01T00:00Z", to: "2026-12-02T00:00Z" },
  };
}

function failure(value: unknown, reason: string, options?: unknown): BookingError {
  try {
    validateExpansionInput(value as Input, options as Options);
  } catch (error) {
    expect(error).toBeInstanceOf(BookingError);
    const bookingError = error as BookingError;
    expect(bookingError.toJSON()).toMatchObject({
      name: "BookingError",
      code: "VALIDATION_FAILED",
      retryable: false,
      details: { reason, value: expect.any(String) },
    });
    expect(Object.keys(bookingError.details).sort()).toEqual(["reason", "value"]);
    expect((bookingError.details.value as string).length).toBeLessThanOrEqual(64);
    return bookingError;
  }
  throw new Error(`Expected ${reason}`);
}

describe("US001 expansion validation (DEC002–DEC004, I1/I5)", () => {
  it("EC001: rejects holes in supplied collections", () => {
    const value = input();
    failure({ ...value, schedule: { ...value.schedule, rules: sparse(1) } }, "invalid_rule");
    failure(
      { ...value, schedule: { ...value.schedule, overrides: sparse(1) } },
      "invalid_override",
    );
    failure(
      {
        ...value,
        schedule: {
          ...value.schedule,
          overrides: [{ date: "2026-12-01", intervals: sparse(1) }],
        },
      },
      "invalid_override",
    );
  });
  it("returns normalized milliseconds, defaults and independent collections from frozen input", () => {
    const value = input();
    value.schedule.timeZone = "Asia/Kolkata";
    value.range.from = new Date("2026-12-01T00:00:00.000Z");
    value.range.to = "2026-12-02T05:30+05:30";
    Object.freeze(value.schedule.rules[0]);
    Object.freeze(value.schedule.rules);
    Object.freeze(value.schedule.overrides[0]!.intervals[0]);
    Object.freeze(value.schedule.overrides[0]!.intervals);
    Object.freeze(value.schedule.overrides[0]);
    Object.freeze(value.schedule.overrides);
    Object.freeze(value.schedule);
    Object.freeze(value.range);
    Object.freeze(value);
    const prepared = validateExpansionInput(value);
    expect(prepared).toEqual({
      timeZone: "Asia/Kolkata",
      range: { startMs: 1796083200000, endMs: 1796169600000 },
      rules: value.schedule.rules,
      overrides: value.schedule.overrides,
      limits: { maxRangeDays: 62, maxIntervals: 100_000 },
    });
    expect(prepared.rules).not.toBe(value.schedule.rules);
    expect(prepared.rules[0]).not.toBe(value.schedule.rules[0]);
    expect(prepared.overrides).not.toBe(value.schedule.overrides);
    expect(prepared.overrides[0]).not.toBe(value.schedule.overrides[0]);
    expect(prepared.overrides[0]!.intervals).not.toBe(value.schedule.overrides[0]!.intervals);
    expect(prepared.overrides[0]!.intervals[0]).not.toBe(value.schedule.overrides[0]!.intervals[0]);
    expect(validateExpansionInput(value)).toEqual(prepared);
  });

  it("accepts empty schedules, closed dates and every ISO weekday", () => {
    const value = input();
    value.schedule.rules = [];
    value.schedule.overrides = [{ date: "2026-12-01", intervals: [] }];
    expect(validateExpansionInput(value).rules).toEqual([]);
    expect(validateExpansionInput(value).overrides).toEqual(value.schedule.overrides);
    for (const weekday of [1, 2, 3, 4, 5, 6, 7] as const) {
      value.schedule.rules = [{ weekday, start: "00:00", end: "24:00" }];
      expect(validateExpansionInput(value).rules).toEqual(value.schedule.rules);
    }
    value.schedule.overrides = [];
    expect(validateExpansionInput(value).overrides).toEqual([]);
  });

  it("EC006/C12: retains unsorted, overlapping, touching and duplicate intervals", () => {
    const value = input();
    value.schedule.rules = [
      { weekday: 1, start: "10:00", end: "12:00" },
      { weekday: 1, start: "09:00", end: "11:00" },
      { weekday: 1, start: "10:00", end: "12:00" },
      { weekday: 1, start: "12:00", end: "13:00" },
    ];
    value.schedule.overrides[0]!.intervals = value.schedule.rules.map(({ start, end }) => ({
      start,
      end,
    }));
    expect(validateExpansionInput(value)).toMatchObject(value.schedule);
  });

  it.each([null, undefined, 0, "schedule", [], {}, { schedule: null }, { schedule: [] }])(
    "EC001: rejects malformed input %j",
    (value) => {
      failure(value, "invalid_schedule");
    },
  );

  it.each([
    {},
    { rules: [] },
    { overrides: [] },
    { rules: null, overrides: [] },
    { rules: [], overrides: {} },
  ])("EC001: rejects malformed schedule arrays %j", (schedule) => {
    failure({ ...input(), schedule }, "invalid_schedule");
  });

  it.each([null, undefined, 1, "rule", []])("EC001: rejects malformed rule %j", (rule) => {
    failure({ ...input(), schedule: { ...input().schedule, rules: [rule] } }, "invalid_rule");
  });

  it.each([null, undefined, 1, "override", [], {}, { date: "2026-12-01", intervals: null }])(
    "EC001: rejects malformed override %j",
    (override) => {
      failure(
        { ...input(), schedule: { ...input().schedule, overrides: [override] } },
        "invalid_override",
      );
    },
  );

  it.each([null, undefined, 1, "interval", []])(
    "EC001: rejects malformed override interval %j",
    (interval) => {
      failure(
        {
          ...input(),
          schedule: {
            ...input().schedule,
            overrides: [{ date: "2026-12-01", intervals: [interval] }],
          },
        },
        "invalid_override",
      );
    },
  );

  it.each([0, 8, 1.5, "1", null, undefined, NaN, Infinity])(
    "EC002: rejects weekday %j",
    (weekday) => {
      failure(
        {
          ...input(),
          schedule: { ...input().schedule, rules: [{ weekday, start: "09:00", end: "10:00" }] },
        },
        "invalid_weekday",
      );
    },
  );

  it.each([
    ["08:00", "07:00", "invalid_interval"],
    ["08:00", "08:00", "empty_interval"],
    ["24:00", "24:00", "end_only_time"],
    ["24:01", "24:00", "invalid_wall_time"],
    ["9:00", "10:00", "invalid_wall_time"],
    ["09:00", "24:01", "invalid_wall_time"],
    ["09:00", "x".repeat(1000), "invalid_wall_time"],
    [undefined, "10:00", "invalid_wall_time"],
    ["09:00", undefined, "invalid_wall_time"],
  ])("EC003/EC004 C3/D3: validates both interval kinds %s–%s", (start, end, reason) => {
    failure(
      { ...input(), schedule: { ...input().schedule, rules: [{ weekday: 1, start, end }] } },
      reason!,
    );
    failure(
      {
        ...input(),
        schedule: {
          ...input().schedule,
          overrides: [{ date: "2026-12-01", intervals: [{ start, end }] }],
        },
      },
      reason!,
    );
  });

  it.each(["2026-02-30", "2026-13-01", "x".repeat(1000), undefined])(
    "EC004/EC007: rejects override date %s",
    (date) => {
      failure(
        { ...input(), schedule: { ...input().schedule, overrides: [{ date, intervals: [] }] } },
        "invalid_date",
      );
    },
  );

  it.each([false, true])("EC005: rejects duplicate dates with closure first %s", (closedFirst) => {
    const value = input();
    const open = value.schedule.overrides[0]!;
    const closed = { date: open.date, intervals: [] };
    value.schedule.overrides = closedFirst ? [closed, open] : [open, closed];
    expect(failure(value, "duplicate_override_date").details.value).toBe(open.date);
    value.schedule.overrides = [open, open];
    failure(value, "duplicate_override_date");
  });

  it("EC007: validates rules on absent weekdays and overrides in another year", () => {
    const value = input();
    value.schedule.rules = [{ weekday: 7, start: "11:00", end: "10:00" }];
    failure(value, "invalid_interval");
    value.schedule.rules = [];
    value.schedule.overrides = [
      { date: "2020-01-01", intervals: [{ start: "00:00", end: "00:00" }] },
    ];
    failure(value, "empty_interval");
  });

  it.each([
    ["Unknown/Zone", "invalid_time_zone"],
    [" UTC ", "invalid_time_zone"],
    ["+05:30", "offset_time_zone"],
    ["x".repeat(1000), "invalid_time_zone"],
    [undefined, "invalid_time_zone"],
  ])("EC008: propagates zone errors for %s", (timeZone, reason) => {
    failure({ ...input(), schedule: { ...input().schedule, timeZone } }, reason!);
  });

  it.each([null, undefined, [], 42])("EC009: rejects malformed range %j", (range) => {
    failure({ ...input(), range }, "invalid_interval");
  });

  it.each([
    [{}, "invalid_instant"],
    [{ from: "2026-12-01T00:00Z" }, "invalid_instant"],
    [{ from: "2026-12-01T00:00", to: "2026-12-02T00:00Z" }, "missing_offset"],
    [{ from: 0, to: 1 }, "invalid_instant"],
    [{ from: "2026-12-01T00:00Z", to: "2026-12-01T00:00Z" }, "empty_interval"],
    [{ from: "2026-12-02T00:00Z", to: "2026-12-01T00:00Z" }, "invalid_interval"],
  ])("EC009: propagates range errors %j", (range, reason) => {
    failure({ ...input(), range }, reason);
  });

  it.each([null, 1, "options", []])("EC019: rejects malformed options %j", (options) => {
    failure(input(), "invalid_expansion_limit", options);
  });

  it.each(["maxRangeDays", "maxIntervals"])("EC019: validates %s", (field) => {
    for (const value of [null, 0, -1, 1.5, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      failure(input(), "invalid_expansion_limit", { [field]: value });
    }
    expect(
      validateExpansionInput(input(), { [field]: Number.MAX_SAFE_INTEGER }).limits[
        field as "maxRangeDays" | "maxIntervals"
      ],
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("EC019: accepts exact elapsed limits and rejects one millisecond over", () => {
    const value = input();
    value.range.to = "2027-02-01T00:00Z";
    expect(validateExpansionInput(value, {}).limits.maxRangeDays).toBe(62);
    value.range.to = "2027-02-01T00:00:00.001Z";
    failure(value, "range_too_large");
    value.range.to = "2126-12-01T00:00Z";
    failure(value, "range_too_large");
    value.range.to = "2027-12-02T00:00Z";
    expect(validateExpansionInput(value, { maxRangeDays: 366 }).limits.maxRangeDays).toBe(366);
    value.range.to = "2026-12-02T00:00:00.001Z";
    failure(value, "range_too_large", { maxRangeDays: 1 });
    value.range.to = "2026-12-02T00:00Z";
    expect(validateExpansionInput(value, { maxRangeDays: 1 }).range.endMs).toBe(1796169600000);
  });

  it("EC019: bounds rule array length before reading any elements", () => {
    const value = input();
    const huge = sparse(100_001);
    Object.defineProperty(huge, 0, {
      get: () => {
        throw new Error("traversed oversized array");
      },
    });

    failure({ ...value, schedule: { ...value.schedule, rules: huge } }, "expansion_too_large");
  });

  it("EC019: counts nested intervals with rules before copying or parsing", () => {
    const value = input();
    expect(validateExpansionInput(value, { maxIntervals: 2 }).limits.maxIntervals).toBe(2);
    failure(value, "expansion_too_large", { maxIntervals: 1 });
    const huge = sparse(100_000);
    Object.defineProperty(huge, 0, {
      get: () => {
        throw new Error("traversed oversized nested array");
      },
    });
    failure(
      {
        ...value,
        schedule: { ...value.schedule, overrides: [{ date: "2026-12-01", intervals: huge }] },
      },
      "expansion_too_large",
    );
    value.schedule.overrides.push({
      date: "2026-12-02",
      intervals: [{ start: "00:00", end: "24:00" }],
    });
    failure(value, "expansion_too_large", { maxIntervals: 2 });
    value.schedule.rules = [];
    value.schedule.overrides = [
      { date: "2026-12-01", intervals: [] },
      { date: "2026-12-02", intervals: [] },
    ];
    failure(value, "expansion_too_large", { maxIntervals: 1 });
    expect(validateExpansionInput(value, { maxIntervals: 2 }).overrides).toHaveLength(2);
  });
});
