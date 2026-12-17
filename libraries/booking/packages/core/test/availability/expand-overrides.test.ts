// C5–C9 use fixed dates, empty-list closures (C7) and half-open clipping (C8/D4).
import { describe, expect, it } from "vite-plus/test";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { clip } from "../../src/intervals/intersect.ts";
import type { MsRange } from "../../src/intervals/merge.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import type { DateOverride, Weekday, WeeklyRule } from "../../src/types/entities.ts";

function range(from: string, to: string): MsRange {
  return { startMs: toEpochMs(from), endMs: toEpochMs(to) };
}

function input(
  timeZone: string,
  rules: WeeklyRule[],
  overrides: DateOverride[],
  from: string,
  to: string,
) {
  return { schedule: { timeZone, rules, overrides }, range: { from, to } };
}

function hours(weekdays: Weekday[], start: string, end: string): WeeklyRule[] {
  return weekdays.map((weekday) => ({ weekday, start, end }));
}

function clipped(request: ReturnType<typeof input>): MsRange[] {
  return clip(
    expandScheduleMs(request).mergedIntervals,
    range(request.range.from, request.range.to),
  );
}

describe("override replacement (ADR-0002/0012/0017; I1/I5/I10)", () => {
  it("C5 opens a date with no weekly rules", () => {
    const result = expandScheduleMs(
      input(
        "America/New_York",
        [],
        [{ date: "2023-06-12", intervals: [{ start: "08:00", end: "17:00" }] }],
        "2023-06-12T00:00Z",
        "2023-06-13T00:00Z",
      ),
    );
    const expected = [range("2023-06-12T12:00Z", "2023-06-12T21:00Z")];
    expect(result).toEqual({ sourceIntervals: expected, mergedIntervals: expected });
  });

  it("C6 replaces every weekly source on the override date and preserves the next date", () => {
    const request = input(
      "America/New_York",
      [...hours([1, 2, 3, 4, 5], "08:00", "17:00"), ...hours([2], "18:00", "20:00")],
      [{ date: "2023-06-13", intervals: [{ start: "10:00", end: "15:00" }] }],
      "2023-06-13T00:00Z",
      "2023-06-15T00:00Z",
    );
    expect(clipped(request)).toEqual([
      range("2023-06-13T14:00Z", "2023-06-13T19:00Z"),
      range("2023-06-14T12:00Z", "2023-06-14T21:00Z"),
    ]);
    expect(expandScheduleMs(request).sourceIntervals).toEqual([
      range("2023-06-12T12:00Z", "2023-06-12T21:00Z"),
      range("2023-06-13T14:00Z", "2023-06-13T19:00Z"),
      range("2023-06-14T12:00Z", "2023-06-14T21:00Z"),
      range("2023-06-15T12:00Z", "2023-06-15T21:00Z"),
    ]);
  });

  it("C7 represents a closed date with intervals: []", () => {
    expect(
      clipped(
        input(
          "Europe/London",
          hours([1, 2, 3, 4, 5], "08:00", "17:00"),
          [{ date: "2023-06-13", intervals: [] }],
          "2023-06-13T00:00Z",
          "2023-06-15T00:00Z",
        ),
      ),
    ).toEqual([range("2023-06-14T07:00Z", "2023-06-14T16:00Z")]);
  });

  it("C8/D4 clips override coverage to the query while retaining its source anchor", () => {
    const request = input(
      "Europe/London",
      [],
      [{ date: "2023-06-13", intervals: [{ start: "09:00", end: "14:00" }] }],
      "2023-06-13T10:00Z",
      "2023-06-13T10:30Z",
    );
    expect(clipped(request)).toEqual([range(request.range.from, request.range.to)]);
    expect(expandScheduleMs(request).sourceIntervals).toEqual([
      range("2023-06-13T08:00Z", "2023-06-13T13:00Z"),
    ]);
  });

  it("C9 selects the nominal local date when override coverage crosses UTC midnight", () => {
    const request = input(
      "America/New_York",
      hours([2, 3], "08:00", "17:00"),
      [
        { date: "2023-06-13", intervals: [{ start: "22:00", end: "23:00" }] },
        { date: "2023-06-14", intervals: [] },
      ],
      "2023-06-14T00:00Z",
      "2023-06-15T00:00Z",
    );
    const expected = [range("2023-06-14T02:00Z", "2023-06-14T03:00Z")];
    expect(clipped(request)).toEqual(expected);
    expect(expandScheduleMs(request).sourceIntervals).toEqual(expected);
  });

  it("EC006 retains overlapping, duplicate and touching override sources in sorted order", () => {
    const result = expandScheduleMs(
      input(
        "UTC",
        hours([2], "00:00", "24:00"),
        [
          {
            date: "2023-06-13",
            intervals: [
              { start: "12:00", end: "14:00" },
              { start: "09:00", end: "12:00" },
              { start: "08:00", end: "11:00" },
              { start: "09:00", end: "12:00" },
            ],
          },
        ],
        "2023-06-13T00:00Z",
        "2023-06-14T00:00Z",
      ),
    );
    expect(result.sourceIntervals).toEqual([
      range("2023-06-13T08:00Z", "2023-06-13T11:00Z"),
      range("2023-06-13T09:00Z", "2023-06-13T12:00Z"),
      range("2023-06-13T09:00Z", "2023-06-13T12:00Z"),
      range("2023-06-13T12:00Z", "2023-06-13T14:00Z"),
    ]);
    expect(result.mergedIntervals).toEqual([range("2023-06-13T08:00Z", "2023-06-13T14:00Z")]);
  });

  it.each([
    { intervals: [], sources: [], end: "2023-06-12T23:00Z" },
    {
      intervals: [{ start: "00:00", end: "01:30" }],
      sources: [range("2023-06-12T23:00Z", "2023-06-13T00:30Z")],
      end: "2023-06-13T00:30Z",
    },
  ])(
    "C10/C11/D2 preserves the prior date beside a closed/custom next date: $end",
    ({ intervals, sources, end }) => {
      const request = input(
        "Europe/London",
        [...hours([1], "23:00", "24:00"), ...hours([2], "00:00", "00:30")],
        [{ date: "2023-06-13", intervals }],
        "2023-06-12T00:00Z",
        "2023-06-14T00:00Z",
      );
      const original = structuredClone(request);
      request.schedule.rules.forEach(Object.freeze);
      request.schedule.overrides.forEach((override) => {
        override.intervals.forEach(Object.freeze);
        Object.freeze(override.intervals);
        Object.freeze(override);
      });
      Object.freeze(request.schedule.rules);
      Object.freeze(request.schedule.overrides);
      Object.freeze(request.schedule);
      Object.freeze(request.range);
      Object.freeze(request);
      const result = expandScheduleMs(request);
      expect(result.sourceIntervals).toEqual([
        range("2023-06-12T22:00Z", "2023-06-12T23:00Z"),
        ...sources,
      ]);
      expect(result.mergedIntervals).toEqual([range("2023-06-12T22:00Z", end)]);
      expect(expandScheduleMs(request)).toEqual(result);
      expect(request).toEqual(original);
    },
  );

  it("keeps a custom next-date gap instead of extending the prior overnight contribution", () => {
    const request = input(
      "UTC",
      [...hours([1], "23:00", "24:00"), ...hours([2], "00:00", "02:00")],
      [{ date: "2023-06-13", intervals: [{ start: "01:00", end: "03:00" }] }],
      "2023-06-12T00:00Z",
      "2023-06-14T00:00Z",
    );
    const expected = [
      range("2023-06-12T23:00Z", "2023-06-13T00:00Z"),
      range("2023-06-13T01:00Z", "2023-06-13T03:00Z"),
    ];
    expect(expandScheduleMs(request)).toEqual({
      sourceIntervals: expected,
      mergedIntervals: expected,
    });
  });

  it("a collapsing override replaces weekly sources before projection without falling back", () => {
    expect(
      expandScheduleMs(
        input(
          "America/New_York",
          hours([7], "09:00", "17:00"),
          [{ date: "2026-03-08", intervals: [{ start: "02:00", end: "03:00" }] }],
          "2026-03-08T05:00Z",
          "2026-03-09T04:00Z",
        ),
      ),
    ).toEqual({ sourceIntervals: [], mergedIntervals: [] });
  });
});
