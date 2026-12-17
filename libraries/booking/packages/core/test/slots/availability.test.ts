import { describe, expect, it } from "vite-plus/test";
import { isBookedRangeAvailable, prepareSlotAvailability } from "../../src/slots/availability.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import { availableStarts, request } from "./us002-helpers.ts";

describe("booked containment and duration lookahead (ADR-0005/0006)", () => {
  it("C26/D2: exact coverage end fits; one millisecond beyond fails", () => {
    const mergedIntervals = Object.freeze([
      Object.freeze({ startMs: 10, endMs: 20 }),
      Object.freeze({ startMs: 30, endMs: 40 }),
    ]);
    const fits = (startMs: number, endMs: number) =>
      isBookedRangeAvailable({ bookedRange: { startMs, endMs }, mergedIntervals });
    expect(fits(10, 20)).toBe(true);
    expect(fits(10, 21)).toBe(false);
    expect(fits(9, 10)).toBe(false);
    expect(fits(20, 21)).toBe(false);
    expect(fits(30, 40)).toBe(true);
    expect(fits(40, 41)).toBe(false);
    expect(
      isBookedRangeAvailable({ bookedRange: { startMs: 10, endMs: 20 }, mergedIntervals: [] }),
    ).toBe(false);
  });

  it("C41/D2: New York 23:00–24:00 fits the final working hour", () => {
    const input = request({ range: { from: "2026-06-01T04:00Z", to: "2026-06-02T04:00Z" } });
    input.schedule.timeZone = "America/New_York";
    input.schedule.overrides = [
      { date: "2026-06-01", intervals: [{ start: "16:00", end: "24:00" }] },
    ];
    expect(availableStarts(input).map(fromEpochMs)).toEqual(
      Array.from({ length: 8 }, (_, i) =>
        fromEpochMs(toEpochMs("2026-06-01T20:00Z") + i * 3_600_000),
      ),
    );
  });

  it("EC005/EC008: only booked bounds must fit, and a slot may end after query to", () => {
    const input = request({ range: { from: "2026-06-01T09:00Z", to: "2026-06-01T09:00:00.001Z" } });
    input.bookingType.bufferBeforeMinutes = 1440;
    input.bookingType.bufferAfterMinutes = 1440;
    expect(availableStarts(input).map(fromEpochMs)).toEqual(["2026-06-01T09:00:00.000Z"]);
  });

  it("EC007/EC008: three-day duration crosses adjacent dates and respects original maxRangeDays", () => {
    const input = request({ range: { from: "2026-06-01T12:00Z", to: "2026-06-01T12:00:00.001Z" } });
    input.schedule = {
      timeZone: "UTC",
      rules: [],
      overrides: Array.from({ length: 5 }, (_, i) => ({
        date: `2026-06-0${i + 1}`,
        intervals: [{ start: "00:00", end: "24:00" }],
      })),
    };
    input.bookingType.durationMinutes = 3 * 1440;
    input.bookingType.slotIntervalMinutes = 60;
    const narrow = availableStarts(input, { maxRangeDays: 1 });
    expect(narrow.map(fromEpochMs)).toEqual(["2026-06-01T12:00:00.000Z"]);
    expect(
      availableStarts(
        { ...input, range: { from: "2026-06-01T00:00Z", to: "2026-06-02T00:00Z" } },
        { maxRangeDays: 1 },
      ).filter((ms) => ms === narrow[0]),
    ).toEqual(narrow);
    input.schedule.overrides[2]!.intervals = [];
    expect(availableStarts(input)).toEqual([]);
  });

  it("lookahead projections consume the unchanged maxIntervals budget", () => {
    const input = request();
    input.bookingType.durationMinutes = 3 * 1440;
    input.schedule = {
      timeZone: "UTC",
      rules: [{ weekday: 1, start: "00:00", end: "24:00" }],
      overrides: [],
    };
    input.range.to = "2026-06-07T00:00Z";
    expect(() =>
      prepareSlotAvailability(validateSlotInput(input, { maxIntervals: 1 })),
    ).toThrowError(
      expect.objectContaining({
        details: { reason: "expansion_too_large", value: expect.any(String) },
      }),
    );
  });

  it("rejects unsupported duration lookahead and calendar padding as out_of_range", () => {
    const prepared = validateSlotInput(request());
    expect(() =>
      prepareSlotAvailability({ ...prepared, durationMs: Number.MAX_SAFE_INTEGER }),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", value: expect.any(String) },
      }),
    );
    const nearEnd = request({ range: { from: "9999-12-31T09:00Z", to: "9999-12-31T10:00Z" } });
    expect(() => prepareSlotAvailability(validateSlotInput(nearEnd))).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "out_of_range" }),
      }),
    );
  });

  it("preserves frozen validated inputs and returns independently owned intervals", () => {
    const prepared = validateSlotInput(request());
    Object.freeze(prepared.schedule.overrides[0]!.intervals[0]);
    Object.freeze(prepared.schedule.overrides[0]!.intervals);
    Object.freeze(prepared.schedule.overrides[0]);
    Object.freeze(prepared.schedule.overrides);
    Object.freeze(prepared.schedule.rules);
    Object.freeze(prepared.schedule);
    Object.freeze(prepared.range);
    Object.freeze(prepared.limits);
    Object.freeze(prepared);
    const first = prepareSlotAvailability(prepared);
    first.sourceIntervals[0]!.startMs += 1;
    expect(prepareSlotAvailability(prepared).sourceIntervals[0]!.startMs).toBe(
      toEpochMs("2026-06-01T09:00Z"),
    );
  });
});

describe("elapsed grids through DST (N1–N4)", () => {
  it.each([
    {
      name: "N1 spring gap",
      timeZone: "America/New_York",
      date: "2026-03-08",
      start: "01:00",
      end: "04:00",
      from: "2026-03-08T06:00Z",
      count: 2,
      step: 60,
    },
    {
      name: "N1 shifted gap anchor",
      timeZone: "America/New_York",
      date: "2026-03-08",
      start: "02:30",
      end: "04:00",
      from: "2026-03-08T07:30Z",
      count: 1,
      step: 30,
    },
    {
      name: "N2 both repeated 01:00 instants",
      timeZone: "America/New_York",
      date: "2026-11-01",
      start: "00:00",
      end: "03:00",
      from: "2026-11-01T04:00Z",
      count: 4,
      step: 60,
    },
    {
      name: "N3 Lord Howe half-hour gap",
      timeZone: "Australia/Lord_Howe",
      date: "2026-10-04",
      start: "01:00",
      end: "04:00",
      from: "2026-10-03T14:30Z",
      count: 5,
      step: 30,
    },
    {
      name: "N3 Kathmandu fractional offset",
      timeZone: "Asia/Kathmandu",
      date: "2026-06-01",
      start: "09:00",
      end: "11:00",
      from: "2026-06-01T03:15Z",
      count: 2,
      step: 60,
    },
    {
      name: "N3 Chatham fractional offset",
      timeZone: "Pacific/Chatham",
      date: "2026-06-01",
      start: "09:00",
      end: "11:00",
      from: "2026-05-31T20:15Z",
      count: 2,
      step: 60,
    },
    {
      name: "N3 Apia skipped nominal date",
      timeZone: "Pacific/Apia",
      date: "2011-12-30",
      start: "09:00",
      end: "10:00",
      from: "2011-12-30T19:00Z",
      count: 1,
      step: 60,
    },
    {
      name: "N4 Santiago midnight transition",
      timeZone: "America/Santiago",
      date: "2026-09-05",
      start: "23:00",
      end: "24:00",
      from: "2026-09-06T03:00Z",
      count: 1,
      step: 60,
    },
  ])("$name", ({ timeZone, date, start, end, from, count, step }) => {
    const startMs = toEpochMs(from);
    const input = request({
      schedule: { timeZone, rules: [], overrides: [{ date, intervals: [{ start, end }] }] },
      range: { from, to: fromEpochMs(startMs + 8 * 3_600_000) },
    });
    input.bookingType.durationMinutes = step;
    expect(availableStarts(input)).toEqual(
      Array.from({ length: count }, (_, i) => startMs + i * step * 60_000),
    );
  });
});
