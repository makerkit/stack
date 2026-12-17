// C cases are adapted to fixed dates, half-open ranges and end-only 24:00 (D2).
import { describe, expect, it } from "vite-plus/test";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { BookingError } from "../../src/errors.ts";
import { clip } from "../../src/intervals/intersect.ts";
import type { MsRange } from "../../src/intervals/merge.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import type { Weekday, WeeklyRule } from "../../src/types/entities.ts";

function range(from: string, to: string): MsRange {
  return { startMs: toEpochMs(from), endMs: toEpochMs(to) };
}

function input(timeZone: string, rules: WeeklyRule[], from: string, to: string) {
  return { schedule: { timeZone, rules, overrides: [] }, range: { from, to } };
}

function hours(weekdays: Weekday[], start: string, end: string): WeeklyRule[] {
  return weekdays.map((weekday) => ({ weekday, start, end }));
}

function reason(fn: () => unknown, expected: string): void {
  expect(fn).toThrow(BookingError);
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: expected, value: expect.any(String) },
    });
  }
}

describe("weekly expansion (ADR-0002/0012/0017; I1/I5/I9/I10)", () => {
  it("C1 preserves New York weekday hours after fall-back, excluding Sunday", () => {
    const request = input(
      "America/New_York",
      hours([1, 2, 3, 4, 5], "09:00", "17:00"),
      "2023-11-05T13:26:14Z",
      "2023-11-11T00:00:00Z",
    );
    const result = expandScheduleMs(request);
    expect(clip(result.mergedIntervals, range(request.range.from, request.range.to))).toEqual(
      [6, 7, 8, 9, 10].map((day) =>
        range(
          `2023-11-${String(day).padStart(2, "0")}T14:00Z`,
          `2023-11-${String(day).padStart(2, "0")}T22:00Z`,
        ),
      ),
    );
  });

  it.each([
    ["Europe/Berlin", "07:00", "16:00"],
    ["Asia/Kolkata", "02:30", "11:30"],
  ])("C4 standalone projection in %s", (zone, start, end) => {
    const result = expandScheduleMs(
      input(zone, hours([1], "08:00", "17:00"), "2026-01-12T00:00Z", "2026-01-13T00:00Z"),
    );
    expect(clip(result.mergedIntervals, range("2026-01-12T00:00Z", "2026-01-13T00:00Z"))).toEqual([
      range(`2026-01-12T${start}Z`, `2026-01-12T${end}Z`),
    ]);
  });

  it("C10/D2 merges each overnight split across London midnight", () => {
    const result = expandScheduleMs(
      input(
        "Europe/London",
        [...hours([1, 2, 3, 4, 5], "23:00", "24:00"), ...hours([2, 3, 4, 5, 6], "00:00", "00:30")],
        "2023-06-12T00:00Z",
        "2023-06-17T23:00Z",
      ),
    );
    expect(clip(result.mergedIntervals, range("2023-06-12T00:00Z", "2023-06-17T23:00Z"))).toEqual(
      [12, 13, 14, 15, 16].map((day) => range(`2023-06-${day}T22:00Z`, `2023-06-${day}T23:30Z`)),
    );
    expect(result.sourceIntervals).toHaveLength(11);
    expect(result.sourceIntervals.at(-1)).toEqual(range("2023-06-19T22:00Z", "2023-06-19T23:00Z"));
  });

  it("C11/D2 joins two full local days without clipping the sources", () => {
    const result = expandScheduleMs(
      input(
        "Europe/London",
        hours([1, 2], "00:00", "24:00"),
        "2023-06-12T00:00Z",
        "2023-06-13T23:00Z",
      ),
    );
    expect(result.sourceIntervals).toEqual([
      range("2023-06-11T23:00Z", "2023-06-12T23:00Z"),
      range("2023-06-12T23:00Z", "2023-06-13T23:00Z"),
    ]);
    expect(result.mergedIntervals).toEqual([range("2023-06-11T23:00Z", "2023-06-13T23:00Z")]);
    expect(clip(result.mergedIntervals, range("2023-06-12T00:00Z", "2023-06-13T23:00Z"))).toEqual([
      range("2023-06-12T00:00Z", "2023-06-13T23:00Z"),
    ]);
  });

  it("C12 retains duplicate, overlapping, touching and unsorted sources in endpoint order", () => {
    const result = expandScheduleMs(
      input(
        "UTC",
        [
          ...hours([1], "08:00", "10:00"),
          ...hours([1], "06:00", "10:00"),
          ...hours([1], "06:00", "09:00"),
          ...hours([1], "06:00", "10:00"),
          ...hours([1], "10:00", "11:00"),
        ],
        "2023-06-12T00:00Z",
        "2023-06-13T00:00Z",
      ),
    );
    expect(result.sourceIntervals).toEqual([
      range("2023-06-12T06:00Z", "2023-06-12T09:00Z"),
      range("2023-06-12T06:00Z", "2023-06-12T10:00Z"),
      range("2023-06-12T06:00Z", "2023-06-12T10:00Z"),
      range("2023-06-12T08:00Z", "2023-06-12T10:00Z"),
      range("2023-06-12T10:00Z", "2023-06-12T11:00Z"),
    ]);
    expect(clip(result.mergedIntervals, range("2023-06-12T00:00Z", "2023-06-13T00:00Z"))).toEqual([
      range("2023-06-12T06:00Z", "2023-06-12T11:00Z"),
    ]);
  });

  it("enumerates both padded dates inclusively using the schedule zone", () => {
    const result = expandScheduleMs(
      input(
        "Asia/Kolkata",
        hours([7, 1, 2], "00:00", "01:00"),
        "2026-01-11T20:00Z",
        "2026-01-12T00:00Z",
      ),
    );
    expect(result.sourceIntervals).toEqual([
      range("2026-01-10T18:30Z", "2026-01-10T19:30Z"),
      range("2026-01-11T18:30Z", "2026-01-11T19:30Z"),
      range("2026-01-12T18:30Z", "2026-01-12T19:30Z"),
    ]);
    expect(clip(result.mergedIntervals, range("2026-01-11T20:00Z", "2026-01-12T00:00Z"))).toEqual(
      [],
    );
  });

  it("EC018 clips at milliseconds and excludes exactly touching endpoints", () => {
    const result = expandScheduleMs(
      input(
        "UTC",
        hours([1], "09:00", "10:00"),
        "2026-01-12T09:00:00.001Z",
        "2026-01-12T09:59:59.999Z",
      ),
    );
    const window = range("2026-01-12T09:00:00.001Z", "2026-01-12T09:59:59.999Z");
    expect(clip(result.mergedIntervals, window)).toEqual([window]);
    expect(result.sourceIntervals).toEqual([range("2026-01-12T09:00Z", "2026-01-12T10:00Z")]);
    expect(clip(result.mergedIntervals, range("2026-01-12T08:00Z", "2026-01-12T09:00Z"))).toEqual(
      [],
    );
    expect(clip(result.mergedIntervals, range("2026-01-12T10:00Z", "2026-01-12T11:00Z"))).toEqual(
      [],
    );
  });

  it("returns empty collections for no rules or no matching weekdays", () => {
    for (const rules of [[], hours([5], "09:00", "10:00")]) {
      expect(
        expandScheduleMs(input("UTC", rules, "2026-01-12T00:00Z", "2026-01-13T00:00Z")),
      ).toEqual({ sourceIntervals: [], mergedIntervals: [] });
    }
  });

  it("EC021 preserves deeply frozen inputs and returns independent collections", () => {
    const request = input(
      "UTC",
      hours([1], "09:00", "10:00"),
      "2026-01-12T00:00Z",
      "2026-01-13T00:00Z",
    );
    const original = structuredClone(request);
    request.schedule.rules.forEach(Object.freeze);
    Object.freeze(request.schedule.rules);
    Object.freeze(request.schedule.overrides);
    Object.freeze(request.schedule);
    Object.freeze(request.range);
    Object.freeze(request);
    const first = expandScheduleMs(request);
    const second = expandScheduleMs(request);
    expect(second).toEqual(first);
    expect(first.sourceIntervals[0]).not.toBe(first.mergedIntervals[0]);
    first.sourceIntervals[0]!.startMs = 0;
    expect(second).toEqual(expandScheduleMs(request));
    expect(request).toEqual(original);
  });

  it("counts dropped gap projections toward the budget, with no partial result", () => {
    const request = input(
      "America/New_York",
      Array.from({ length: 6 }, () => hours([7], "02:00", "03:00")[0]!),
      "2026-03-08T05:00Z",
      "2026-03-09T04:00Z",
    );
    expect(expandScheduleMs(request, { maxIntervals: 6 })).toEqual({
      sourceIntervals: [],
      mergedIntervals: [],
    });
    request.range.to = "2026-03-15T08:00Z";
    reason(() => expandScheduleMs(request, { maxIntervals: 11 }), "expansion_too_large");
  });

  it("checks the projection budget including padded dates", () => {
    const request = input(
      "UTC",
      hours([7, 1, 2], "09:00", "10:00").flatMap((rule) => [rule, rule]),
      "2026-01-12T00:00Z",
      "2026-01-19T00:00Z",
    );
    expect(expandScheduleMs(request, { maxIntervals: 12 }).sourceIntervals).toHaveLength(12);
    reason(() => expandScheduleMs(request, { maxIntervals: 11 }), "expansion_too_large");
  });

  it.each([
    ["UTC", "0001-01-01T12:00Z", "0001-01-02T12:00Z", "09:00", "10:00"],
    ["UTC", "9999-12-30T12:00Z", "9999-12-31T12:00Z", "09:00", "10:00"],
    ["Asia/Kolkata", "0001-01-02T12:00Z", "0001-01-03T12:00Z", "00:00", "01:00"],
  ])(
    "EC020 rejects unsupported padding or projection: %s %s %s %s–%s",
    (zone, from, to, start, end) => {
      reason(
        () => expandScheduleMs(input(zone, hours([1, 2, 3, 4, 5, 6, 7], start, end), from, to)),
        "out_of_range",
      );
    },
  );
});
