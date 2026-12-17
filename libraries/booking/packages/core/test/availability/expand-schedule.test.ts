import { describe, expect, it } from "vite-plus/test";
import * as core from "../../src/index.ts";
import { BookingError, expandSchedule } from "../../src/index.ts";
import type { ExpandScheduleInput } from "../../src/index.ts";

function request(): ExpandScheduleInput {
  return {
    schedule: {
      timeZone: "Asia/Kolkata",
      rules: [
        { weekday: 1, start: "12:00", end: "15:00" },
        { weekday: 1, start: "09:00", end: "12:00" },
        { weekday: 1, start: "17:00", end: "18:00" },
      ],
      overrides: [],
    },
    range: { from: "2026-06-08T10:00:00.123+05:30", to: "2026-06-08T17:30:00.456+05:30" },
  };
}

describe("public synchronous expandSchedule (ADR-0002/0012/0017; I1/I5)", () => {
  it("returns sorted merged coverage with exact clipping and UTC millisecond formatting", () => {
    const result = expandSchedule(request());
    expect(result).not.toBeInstanceOf(Promise);
    expect(result).toEqual({
      intervals: [
        { startsAt: "2026-06-08T04:30:00.123Z", endsAt: "2026-06-08T09:30:00.000Z" },
        { startsAt: "2026-06-08T11:30:00.000Z", endsAt: "2026-06-08T12:00:00.456Z" },
      ],
    });
  });

  it("accepts Date query endpoints and applies replacement overrides", () => {
    const input = request();
    input.range = {
      from: new Date("2026-06-08T00:00:00Z"),
      to: new Date("2026-06-09T00:00:00Z"),
    };
    input.schedule.overrides = [
      { date: "2026-06-08", intervals: [{ start: "10:00", end: "11:00" }] },
    ];
    expect(expandSchedule(input)).toEqual({
      intervals: [{ startsAt: "2026-06-08T04:30:00.000Z", endsAt: "2026-06-08T05:30:00.000Z" }],
    });
  });

  it("returns empty availability for an empty definition, closure or endpoint-only contact", () => {
    const input = request();
    input.schedule.overrides = [{ date: "2026-06-08", intervals: [] }];
    expect(expandSchedule(input)).toEqual({ intervals: [] });
    input.schedule.overrides = [];
    input.range = { from: "2026-06-08T12:30:00Z", to: "2026-06-09T00:00:00Z" };
    expect(expandSchedule(input)).toEqual({ intervals: [] });
    input.schedule.rules = [];
    expect(expandSchedule(input)).toEqual({ intervals: [] });
  });

  it.each([
    { from: "2026-06-08T00:00Z", to: "2026-06-08T00:00Z", reason: "empty_interval" },
    { from: "2026-06-09T00:00Z", to: "2026-06-08T00:00Z", reason: "invalid_interval" },
    { from: "2026-06-08T00:00", to: "2026-06-09T00:00Z", reason: "missing_offset" },
    { from: "invalid", to: "2026-06-09T00:00Z", reason: "invalid_instant" },
  ])("throws synchronous bounded validation errors: $reason", ({ from, to, reason }) => {
    expect(() => expandSchedule({ ...request(), range: { from, to } })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        retryable: false,
        details: { reason, value: expect.any(String) },
      }),
    );
  });

  it("passes both budgets to the engine, including custom limits", () => {
    const input = request();
    expect(() => expandSchedule(input, { maxRangeDays: 0 })).toThrow(BookingError);
    expect(() => expandSchedule(input, { maxIntervals: 2 })).toThrowError(
      expect.objectContaining({
        details: { reason: "expansion_too_large", value: expect.any(String) },
      }),
    );
    input.range = { from: "2026-06-08T00:00Z", to: "2026-08-10T00:00Z" };
    expect(() => expandSchedule(input)).toThrowError(
      expect.objectContaining({
        details: { reason: "range_too_large", value: expect.any(String) },
      }),
    );
    expect(expandSchedule(input, { maxRangeDays: 63, maxIntervals: 100 }).intervals).toHaveLength(
      18,
    );
  });

  it("EC021/I5 shares frozen inputs across concurrent callers and owns every returned interval", async () => {
    const input = request();
    input.schedule.overrides = [
      { date: "2026-06-08", intervals: [{ start: "10:00", end: "12:00" }] },
    ];
    const original = structuredClone(input);
    input.schedule.rules.forEach(Object.freeze);
    input.schedule.overrides.forEach((override) => {
      override.intervals.forEach(Object.freeze);
      Object.freeze(override.intervals);
      Object.freeze(override);
    });
    Object.freeze(input.schedule.rules);
    Object.freeze(input.schedule.overrides);
    Object.freeze(input.schedule);
    Object.freeze(input.range);
    Object.freeze(input);
    const independent = expandSchedule(input);
    const results = await Promise.all(Array.from({ length: 8 }, async () => expandSchedule(input)));
    for (const result of results) {
      expect(result).toEqual(independent);
      expect(result.intervals).not.toBe(independent.intervals);
      expect(result.intervals[0]).not.toBe(independent.intervals[0]);
    }
    results[0]!.intervals[0]!.startsAt = "changed by caller";
    expect(expandSchedule(input)).toEqual(independent);
    expect(input).toEqual(original);
  });

  it("keeps projection, padded expansion, interval algebra and Temporal internal", () => {
    for (const name of ["Temporal", "expandScheduleMs", "projectWallInterval", "clip", "merge"]) {
      expect(core).not.toHaveProperty(name);
    }
  });
});
