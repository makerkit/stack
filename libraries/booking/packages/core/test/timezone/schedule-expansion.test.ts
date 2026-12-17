import { describe, expect, it } from "vite-plus/test";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { projectWallInterval } from "../../src/availability/project-wall-interval.ts";
import { Temporal } from "../../src/internal/temporal.ts";
import type { MsRange } from "../../src/intervals/merge.ts";
import { toEpochMs } from "../../src/time/instant.ts";
import type { DateOverride, Weekday, WeeklyRule } from "../../src/types/entities.ts";
import type { WallTimeInterval } from "../../src/types/time.ts";

function range(from: string, to: string): MsRange {
  return { startMs: toEpochMs(from), endMs: toEpochMs(to) };
}

function expand(
  timeZone: string,
  rules: WeeklyRule[],
  overrides: DateOverride[],
  from: string,
  to: string,
) {
  return expandScheduleMs({ schedule: { timeZone, rules, overrides }, range: { from, to } });
}

// Authored N-cases: fixed UTC endpoints and elapsed hours, independent of the
// projection helper. Seasons refer to the zone's local hemisphere.
const transitionDays = [
  [
    "N1 New York spring",
    "America/New_York",
    "2026-03-08",
    "2026-03-08T05:00Z",
    "2026-03-09T04:00Z",
    23,
  ],
  [
    "N2 New York fall",
    "America/New_York",
    "2026-11-01",
    "2026-11-01T04:00Z",
    "2026-11-02T05:00Z",
    25,
  ],
  ["N1 London spring", "Europe/London", "2026-03-29", "2026-03-29T00:00Z", "2026-03-29T23:00Z", 23],
  ["N2 London fall", "Europe/London", "2026-10-25", "2026-10-24T23:00Z", "2026-10-26T00:00Z", 25],
  [
    "N1 Sydney spring",
    "Australia/Sydney",
    "2026-10-04",
    "2026-10-03T14:00Z",
    "2026-10-04T13:00Z",
    23,
  ],
  [
    "N2 Sydney fall",
    "Australia/Sydney",
    "2026-04-05",
    "2026-04-04T13:00Z",
    "2026-04-05T14:00Z",
    25,
  ],
  [
    "N1 Lord Howe spring",
    "Australia/Lord_Howe",
    "2026-10-04",
    "2026-10-03T13:30Z",
    "2026-10-04T13:00Z",
    23.5,
  ],
  [
    "N2 Lord Howe fall",
    "Australia/Lord_Howe",
    "2026-04-05",
    "2026-04-04T13:00Z",
    "2026-04-05T13:30Z",
    24.5,
  ],
  [
    "N1/N4 Santiago spring midnight",
    "America/Santiago",
    "2026-09-06",
    "2026-09-06T04:00Z",
    "2026-09-07T03:00Z",
    23,
  ],
  [
    "N2 Santiago fall repeated evening",
    "America/Santiago",
    "2026-04-04",
    "2026-04-04T03:00Z",
    "2026-04-05T04:00Z",
    25,
  ],
  [
    "N3 Chatham spring",
    "Pacific/Chatham",
    "2026-09-27",
    "2026-09-26T11:15Z",
    "2026-09-27T10:15Z",
    23,
  ],
  [
    "N3 Chatham fall",
    "Pacific/Chatham",
    "2026-04-05",
    "2026-04-04T10:15Z",
    "2026-04-05T11:15Z",
    25,
  ],
] as const;

describe("schedule expansion timezone evidence (ADR-0002/0012/0017; DEC005–DEC007)", () => {
  describe.each(transitionDays)("%s", (_name, timeZone, date, from, to, hours) => {
    // Temporal ISO weekdays are guaranteed to be integers 1–7.
    const weekday = Temporal.PlainDate.from(date).dayOfWeek as Weekday;
    const interval = { start: "00:00", end: "24:00" };
    const expected = range(from, to);

    it("expands a weekly full day to its actual elapsed length (EC013)", () => {
      expect(projectWallInterval({ date, timeZone, interval })).toEqual(expected);
      expect(expand(timeZone, [{ weekday, ...interval }], [], from, to)).toEqual({
        sourceIntervals: [expected],
        mergedIntervals: [expected],
      });
      expect(expected.endMs - expected.startMs).toBe(hours * 3_600_000);
    });

    it("replaces weekly hours with a transition-date override", () => {
      expect(
        expand(
          timeZone,
          [{ weekday, start: "12:00", end: "13:00" }],
          [{ date, intervals: [interval] }],
          from,
          to,
        ),
      ).toEqual({ sourceIntervals: [expected], mergedIntervals: [expected] });
    });

    it("I10 preserves ordinary weekly wall endpoints across the transition at the source seam", () => {
      const localDate = Temporal.PlainDate.from(date);
      const dates = [localDate.subtract({ days: 1 }), localDate, localDate.add({ days: 1 })];
      const rules = dates.map((day): WeeklyRule => ({
        weekday: day.dayOfWeek as Weekday,
        start: "09:00",
        end: "10:00",
      }));
      const sources = expand(timeZone, rules, [], from, to).sourceIntervals;
      expect(sources).toHaveLength(3);
      // Inspect individual sources before merge/clip so a fixed-24-hour
      // recurrence or a lost grid anchor cannot hide in a union.
      expect(
        sources.map(({ startMs, endMs }) => {
          const start =
            Temporal.Instant.fromEpochMilliseconds(startMs).toZonedDateTimeISO(timeZone);
          const end = Temporal.Instant.fromEpochMilliseconds(endMs).toZonedDateTimeISO(timeZone);
          return [
            start.toPlainDate().toString(),
            start.toPlainTime().toString(),
            end.toPlainDate().toString(),
            end.toPlainTime().toString(),
          ];
        }),
      ).toEqual(dates.map((day) => [day.toString(), "09:00:00", day.toString(), "10:00:00"]));
    });
  });

  it.each([
    {
      name: "gap start shifts rather than clamps",
      interval: { start: "02:30", end: "04:00" },
      expected: range("2026-03-08T07:30Z", "2026-03-08T08:00Z"),
    },
    {
      name: "both gap endpoints shift and retain 30 minutes",
      interval: { start: "02:10", end: "02:40" },
      expected: range("2026-03-08T07:10Z", "2026-03-08T07:40Z"),
    },
    {
      name: "gap end shifts",
      interval: { start: "01:30", end: "02:30" },
      expected: range("2026-03-08T06:30Z", "2026-03-08T07:30Z"),
    },
    {
      name: "equal mapped endpoints collapse",
      interval: { start: "02:00", end: "03:00" },
      expected: null,
    },
    {
      name: "inverted mapped endpoints disappear",
      interval: { start: "02:30", end: "03:00" },
      expected: null,
    },
  ])("N1/I10/EC010–EC011 $name at the override source seam", ({ interval, expected }) => {
    const date = "2026-03-08";
    const timeZone = "America/New_York";
    expect(projectWallInterval({ date, timeZone, interval })).toEqual(expected);
    const sources = expected === null ? [] : [expected];
    expect(
      expand(
        timeZone,
        [{ weekday: 7, start: "09:00", end: "17:00" }],
        [{ date, intervals: [interval] }],
        "2026-03-08T05:00Z",
        "2026-03-09T04:00Z",
      ),
    ).toEqual({ sourceIntervals: sources, mergedIntervals: sources });
  });

  it("N2/EC012 New York midnight–03:00 spans four elapsed hours", () => {
    const date = "2026-11-01";
    const timeZone = "America/New_York";
    const interval = { start: "00:00", end: "03:00" };
    const expected = range("2026-11-01T04:00Z", "2026-11-01T08:00Z");
    expect(projectWallInterval({ date, timeZone, interval })).toEqual(expected);
    expect(
      expand(
        timeZone,
        [],
        [{ date, intervals: [interval] }],
        "2026-11-01T04:00Z",
        "2026-11-02T05:00Z",
      ),
    ).toEqual({ sourceIntervals: [expected], mergedIntervals: [expected] });
    expect(expected.endMs - expected.startMs).toBe(4 * 3_600_000);
  });

  it.each([
    ["America/New_York", "2026-11-01", "01:10", "01:40", "2026-11-01T05:10Z", "2026-11-01T05:40Z"],
    ["Europe/London", "2026-10-25", "01:10", "01:40", "2026-10-25T00:10Z", "2026-10-25T00:40Z"],
    ["Australia/Sydney", "2026-04-05", "02:10", "02:40", "2026-04-04T15:10Z", "2026-04-04T15:40Z"],
    [
      "Australia/Lord_Howe",
      "2026-04-05",
      "01:40",
      "01:50",
      "2026-04-04T14:40Z",
      "2026-04-04T14:50Z",
    ],
    ["America/Santiago", "2026-04-04", "23:10", "23:40", "2026-04-05T02:10Z", "2026-04-05T02:40Z"],
    ["Pacific/Chatham", "2026-04-05", "03:00", "03:30", "2026-04-04T13:15Z", "2026-04-04T13:45Z"],
  ])(
    "N2/N3/I10 %s ambiguous endpoints both choose the earlier occurrence (EC012)",
    (timeZone, date, start, end, from, to) => {
      const interval = { start, end };
      const expected = range(from, to);
      expect(projectWallInterval({ date, timeZone, interval })).toEqual(expected);
      expect(expand(timeZone, [], [{ date, intervals: [interval] }], from, to)).toEqual({
        sourceIntervals: [expected],
        mergedIntervals: [expected],
      });
    },
  );

  it.each([
    ["Asia/Kathmandu", "2026-01-12", "2026-01-12T03:15Z", "2026-01-12T04:15Z"],
    ["Asia/Kolkata", "2026-01-12", "2026-01-12T03:30Z", "2026-01-12T04:30Z"],
    ["Asia/Kathmandu", "1900-01-01", "1900-01-01T03:18:44Z", "1900-01-01T04:18:44Z"],
    ["Asia/Kolkata", "1900-01-01", "1900-01-01T03:38:50Z", "1900-01-01T04:38:50Z"],
  ])("N3/I10 %s preserves minute/second offsets on %s (EC022)", (timeZone, date, from, to) => {
    const interval = { start: "09:00", end: "10:00" };
    const expected = range(from, to);
    expect(projectWallInterval({ date, timeZone, interval })).toEqual(expected);
    expect(expand(timeZone, [], [{ date, intervals: [interval] }], from, to)).toEqual({
      sourceIntervals: [expected],
      mergedIntervals: [expected],
    });
  });

  it("N4 Santiago 24:00 ends at the next date's actual start despite absent midnight (EC014)", () => {
    const prior = range("2026-09-06T03:00Z", "2026-09-06T04:00Z");
    const next = range("2026-09-06T04:00Z", "2026-09-06T05:00Z");
    expect(
      projectWallInterval({
        date: "2026-09-05",
        timeZone: "America/Santiago",
        interval: { start: "23:00", end: "24:00" },
      }),
    ).toEqual(prior);
    expect(
      expand(
        "America/Santiago",
        [
          { weekday: 6, start: "23:00", end: "24:00" },
          { weekday: 7, start: "00:00", end: "02:00" },
        ],
        [],
        "2026-09-06T03:00Z",
        "2026-09-06T05:00Z",
      ),
    ).toEqual({
      sourceIntervals: [prior, next],
      mergedIntervals: [range("2026-09-06T03:00Z", "2026-09-06T05:00Z")],
    });
    expect(
      Temporal.Instant.fromEpochMilliseconds(prior.endMs)
        .toZonedDateTimeISO("America/Santiago")
        .toPlainTime()
        .toString(),
    ).toBe("01:00:00");
  });

  describe("N3/N4 Apia skipped nominal date 2011-12-30 (EC015)", () => {
    const shifted = range("2011-12-30T19:00Z", "2011-12-30T20:00Z");
    const next = range("2011-12-30T19:30Z", "2011-12-30T20:30Z");
    const partial = [{ start: "09:00", end: "10:00" }];
    const full = [{ start: "00:00", end: "24:00" }];
    const nextHours = [{ start: "09:30", end: "10:30" }];
    const cases: {
      name: string;
      skippedIntervals: WallTimeInterval[];
      nextIntervals: WallTimeInterval[];
      sources: MsRange[];
      merged: MsRange[];
    }[] = [
      {
        name: "full skipped day collapses beside a closed next date",
        skippedIntervals: full,
        nextIntervals: [],
        sources: [],
        merged: [],
      },
      {
        name: "full skipped day collapses without suppressing next-date override",
        skippedIntervals: full,
        nextIntervals: nextHours,
        sources: [next],
        merged: [next],
      },
      {
        name: "partial skipped-date override survives next-date closure",
        skippedIntervals: partial,
        nextIntervals: [],
        sources: [shifted],
        merged: [shifted],
      },
      {
        name: "skipped-date closure leaves next-date override intact",
        skippedIntervals: [],
        nextIntervals: nextHours,
        sources: [next],
        merged: [next],
      },
      {
        name: "both dates select their own overrides before overlapping projections merge",
        skippedIntervals: partial,
        nextIntervals: nextHours,
        sources: [shifted, next],
        merged: [range("2011-12-30T19:00Z", "2011-12-30T20:30Z")],
      },
      {
        name: "identical shifted and next-date projections retain distinct sources",
        skippedIntervals: partial,
        nextIntervals: partial,
        sources: [shifted, shifted],
        merged: [shifted],
      },
    ];

    it.each(cases)("$name", ({ skippedIntervals, nextIntervals, sources, merged }) => {
      expect(
        expand(
          "Pacific/Apia",
          [
            { weekday: 5, start: "08:00", end: "17:00" },
            { weekday: 6, start: "08:00", end: "17:00" },
          ],
          [
            { date: "2011-12-30", intervals: skippedIntervals },
            { date: "2011-12-31", intervals: nextIntervals },
          ],
          "2011-12-29T10:00Z",
          "2011-12-31T10:00Z",
        ),
      ).toEqual({ sourceIntervals: sources, mergedIntervals: merged });
    });
  });

  // C41/D2: expansion only; 24:00 replaces 23:59 and no fit tolerance applies.
  it.each([
    ["2026-03-08", "2026-03-08T20:00Z", "2026-03-09T04:00Z"],
    ["2026-11-01", "2026-11-01T21:00Z", "2026-11-02T05:00Z"],
  ])("C41/D2 New York 16:00–24:00 reaches exact next local midnight on %s", (_date, from, to) => {
    const expected = range(from, to);
    expect(
      expand("America/New_York", [{ weekday: 7, start: "16:00", end: "24:00" }], [], from, to),
    ).toEqual({ sourceIntervals: [expected], mergedIntervals: [expected] });
  });
});
