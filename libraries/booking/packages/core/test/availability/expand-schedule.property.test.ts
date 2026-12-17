import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { projectWallInterval } from "../../src/availability/project-wall-interval.ts";
import { Temporal } from "../../src/internal/temporal.ts";
import { clip } from "../../src/intervals/intersect.ts";
import { merge } from "../../src/intervals/merge.ts";
import type { MsRange } from "../../src/intervals/merge.ts";
import type { Weekday } from "../../src/types/entities.ts";
import type { WallTimeInterval } from "../../src/types/time.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { queryRange, schedule } from "../arbitraries/schedules.ts";
import { instantNearTransition } from "../arbitraries/transitions.ts";
import { ruleInterval } from "../arbitraries/wall-times.ts";
import { zone } from "../arbitraries/zones.ts";

type Request = Parameters<typeof expandScheduleMs>[0];
type WallCase = { date: string; timeZone: string; interval: WallTimeInterval };

const request = schedule.chain((definition) =>
  queryRange(definition.timeZone).map((range): Request => ({ schedule: definition, range })),
);
const wallCase = zone.chain((timeZone) =>
  fc.record({
    timeZone: fc.constant(timeZone),
    date: instantNearTransition(timeZone).map((instant) =>
      Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone).toPlainDate().toString(),
    ),
    interval: ruleInterval,
  }),
);

// Authored semantic examples, replayed before random cases. Keep any future
// shrunk counterexamples here so seed or generator changes cannot lose them.
const wallExamples: WallCase[] = [
  ...[
    { start: "02:30", end: "04:00" },
    { start: "02:10", end: "02:40" },
    { start: "02:00", end: "03:00" },
    { start: "02:30", end: "03:00" },
    { start: "00:00", end: "24:00" },
  ].map((interval) => ({ date: "2026-03-08", timeZone: "America/New_York", interval })),
  { date: "2026-11-01", timeZone: "America/New_York", interval: { start: "01:10", end: "01:40" } },
  { date: "2026-11-01", timeZone: "America/New_York", interval: { start: "00:00", end: "24:00" } },
  {
    date: "2026-10-04",
    timeZone: "Australia/Lord_Howe",
    interval: { start: "02:10", end: "03:00" },
  },
  {
    date: "2026-04-05",
    timeZone: "Australia/Lord_Howe",
    interval: { start: "00:00", end: "24:00" },
  },
  { date: "2026-09-05", timeZone: "America/Santiago", interval: { start: "23:00", end: "24:00" } },
  { date: "2011-12-30", timeZone: "Pacific/Apia", interval: { start: "00:00", end: "24:00" } },
  { date: "2011-12-30", timeZone: "Pacific/Apia", interval: { start: "09:00", end: "10:00" } },
];

function windowOf(input: Request): MsRange {
  return {
    startMs: Temporal.Instant.from(input.range.from as string).epochMilliseconds,
    endMs: Temporal.Instant.from(input.range.to as string).epochMilliseconds,
  };
}

function clipped(input: Request): MsRange[] {
  return clip(expandScheduleMs(input).mergedIntervals, windowOf(input));
}

// Inspect both disambiguations rather than calling compatible as production
// does. Matching earlier candidates win overlaps; absent walls shift by the gap.
function endpoint(date: string, timeZone: string, time: string) {
  const localDate = Temporal.PlainDate.from(date);
  const nominal =
    time === "24:00"
      ? localDate.add({ days: 1 }).toPlainDateTime("00:00")
      : localDate.toPlainDateTime(time);
  const fields = {
    timeZone,
    year: nominal.year,
    month: nominal.month,
    day: nominal.day,
    hour: nominal.hour,
    minute: nominal.minute,
  };
  const earlier = Temporal.ZonedDateTime.from(fields, { disambiguation: "earlier" });
  const later = Temporal.ZonedDateTime.from(fields, { disambiguation: "later" });
  let mapped = later;
  if (time === "24:00") {
    mapped = later.startOfDay();
  } else if (earlier.toPlainDateTime().equals(nominal)) {
    mapped = earlier;
  }
  return {
    mapped,
    nominal,
    shiftMs: nominal.until(mapped.toPlainDateTime()).total({ unit: "milliseconds" }),
  };
}

function projected(input: WallCase): MsRange | null {
  const startMs = endpoint(input.date, input.timeZone, input.interval.start).mapped
    .epochMilliseconds;
  const endMs = endpoint(input.date, input.timeZone, input.interval.end).mapped.epochMilliseconds;
  return startMs < endMs ? { startMs, endMs } : null;
}

function isolated(input: WallCase): Request {
  // UTC bounds include even a skipped nominal date without projecting it.
  const date = Temporal.PlainDate.from(input.date);
  return {
    schedule: {
      timeZone: input.timeZone,
      rules: [],
      overrides: [{ date: input.date, intervals: [input.interval] }],
    },
    range: {
      from: `${date.subtract({ days: 2 }).toString()}T00:00:00Z`,
      to: `${date.add({ days: 3 }).toString()}T00:00:00Z`,
    },
  };
}

// Scan the small definition per date, independently of production's indexes.
// Keep duplicates and project with the independent endpoint oracle above.
function replacementSources(input: Request): MsRange[] {
  const { timeZone, rules, overrides } = input.schedule;
  const window = windowOf(input);
  const first = Temporal.Instant.fromEpochMilliseconds(window.startMs)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .subtract({ days: 1 });
  const last = Temporal.Instant.fromEpochMilliseconds(window.endMs)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .add({ days: 1 });
  const sources: MsRange[] = [];
  for (
    let date = first;
    Temporal.PlainDate.compare(date, last) <= 0;
    date = date.add({ days: 1 })
  ) {
    const override = overrides.find((candidate) => candidate.date === date.toString());
    const intervals =
      override === undefined
        ? rules.filter((rule) => rule.weekday === date.dayOfWeek)
        : override.intervals;
    for (const interval of intervals) {
      const source = projected({ date: date.toString(), timeZone, interval });
      if (source !== null) sources.push(source);
    }
  }
  return sources.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

const replacementRequest = request.chain((input) => {
  const date = Temporal.Instant.from(input.range.from as string)
    .toZonedDateTimeISO(input.schedule.timeZone)
    .toPlainDate();
  const nextDate = date.add({ days: 1 }).toString();
  // Guarantee in-range custom and closed dates, in addition to shared random
  // overrides which may all fall outside this query.
  return fc.array(ruleInterval, { maxLength: 3 }).map((intervals): Request => ({
    ...input,
    schedule: {
      ...input.schedule,
      overrides: [
        ...input.schedule.overrides.filter(
          (override) => override.date !== date.toString() && override.date !== nextDate,
        ),
        { date: date.toString(), intervals },
        { date: nextDate, intervals: [] },
      ],
    },
  }));
});
const apiaReplacement = (closeSkipped: boolean): Request => ({
  schedule: {
    timeZone: "Pacific/Apia",
    rules: [
      { weekday: 5, start: "08:00", end: "11:00" },
      { weekday: 6, start: "08:00", end: "11:00" },
    ],
    overrides: [
      { date: "2011-12-30", intervals: closeSkipped ? [] : [{ start: "09:00", end: "10:00" }] },
      { date: "2011-12-31", intervals: closeSkipped ? [{ start: "09:30", end: "10:30" }] : [] },
    ],
  },
  range: { from: "2011-12-29T00:00:00Z", to: "2012-01-02T00:00:00Z" },
});

describe("schedule expansion properties (ADR-0002/0012/0017)", () => {
  it("P7/I9: any interior millisecond split preserves clipped union (EC018/D4)", () => {
    assertProperty(
      fc.property(
        request.chain((input) => {
          const { startMs, endMs } = windowOf(input);
          return fc
            .integer({ min: startMs + 1, max: endMs - 1 })
            .map((split) => ({ input, split }));
        }),
        ({ input, split }) => {
          const boundary = Temporal.Instant.fromEpochMilliseconds(split).toString();
          expect(
            merge([
              ...clipped({ ...input, range: { ...input.range, to: boundary } }),
              ...clipped({ ...input, range: { ...input.range, from: boundary } }),
            ]),
          ).toEqual(clipped(input));
        },
      ),
      {
        examples: [
          [
            {
              input: {
                schedule: {
                  timeZone: "UTC",
                  rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
                  overrides: [],
                },
                range: { from: "2026-06-01T09:00Z", to: "2026-06-01T17:00Z" },
              },
              split: Temporal.Instant.from("2026-06-01T12:00:00.001Z").epochMilliseconds,
            },
          ],
          [
            {
              input: apiaReplacement(false),
              split: Temporal.Instant.from("2011-12-30T19:30:00.001Z").epochMilliseconds,
            },
          ],
        ],
      },
    );
  }, 120_000);

  it("P8: output is contained, nonempty, sorted, disjoint and non-touching", () => {
    assertProperty(
      fc.property(request, (input) => {
        const window = windowOf(input);
        let previousEnd = -Infinity;
        for (const interval of clipped(input)) {
          expect(interval.startMs).toBeGreaterThanOrEqual(window.startMs);
          expect(interval.endMs).toBeLessThanOrEqual(window.endMs);
          expect(interval.startMs).toBeLessThan(interval.endMs);
          expect(previousEnd).toBeLessThan(interval.startMs);
          previousEnd = interval.endMs;
        }
      }),
    );
  }, 120_000);

  it("P9/I10: isolated sources preserve walls, shift gaps and choose earlier overlaps", () => {
    assertProperty(
      fc.property(wallCase, (input) => {
        const expected = projected(input);
        expect(projectWallInterval(input)).toEqual(expected);
        expect(expandScheduleMs(isolated(input)).sourceIntervals).toEqual(
          expected === null ? [] : [expected],
        );
        // Exercise the weekly path too, with fewer than seven padded dates so
        // the chosen weekday occurs exactly once. Compare before clipping.
        const date = Temporal.PlainDate.from(input.date);
        expect(
          expandScheduleMs({
            schedule: {
              timeZone: input.timeZone,
              rules: [{ weekday: date.dayOfWeek as Weekday, ...input.interval }],
              overrides: [],
            },
            range: {
              from: `${input.date}T00:00:00Z`,
              to: `${date.add({ days: 1 }).toString()}T00:00:00Z`,
            },
          }).sourceIntervals,
        ).toEqual(expected === null ? [] : [expected]);
      }),
      { examples: wallExamples.map((input) => [input]) },
    );
  }, 120_000);

  it("P10: nominal-date replacement matches independent sources, including closed/skipped dates", () => {
    assertProperty(
      fc.property(replacementRequest, (input) => {
        const expected = replacementSources(input);
        const actual = expandScheduleMs(input);
        expect(actual.sourceIntervals).toEqual(expected);
        expect(actual.mergedIntervals).toEqual(merge(expected));
        expect(clipped(input)).toEqual(clip(expected, windowOf(input)));
      }),
      { examples: [[apiaReplacement(false)], [apiaReplacement(true)]] },
    );
  }, 120_000);

  it("P11: pre-union duration = wall duration + endpoint shifts - offset change", () => {
    assertProperty(
      fc.property(wallCase, (input) => {
        const start = endpoint(input.date, input.timeZone, input.interval.start);
        const end = endpoint(input.date, input.timeZone, input.interval.end);
        const wallMs = start.nominal.until(end.nominal).total({ unit: "milliseconds" });
        const offsetChangeMs =
          (end.mapped.offsetNanoseconds - start.mapped.offsetNanoseconds) / 1_000_000;
        const elapsedMs = wallMs + end.shiftMs - start.shiftMs - offsetChangeMs;
        const sources = expandScheduleMs(isolated(input)).sourceIntervals;
        if (elapsedMs <= 0) expect(sources).toEqual([]);
        else {
          expect(sources).toHaveLength(1);
          expect(sources.map((source) => source.endMs - source.startMs)).toEqual([elapsedMs]);
        }
      }),
      { examples: wallExamples.map((input) => [input]) },
    );
  }, 120_000);
});

// The oracle widens UTC bounds by three elapsed days. It deliberately does not
// derive local-date padding from either endpoint as the expansion engine does.
describe("CE4 narrow expansion equals clipped independent wide expansion", () => {
  function assertWideClip(input: Request): void {
    const narrow = windowOf(input);
    const wide = {
      ...input,
      range: {
        from: new Date(narrow.startMs - 3 * 86_400_000).toISOString(),
        to: new Date(narrow.endMs + 3 * 86_400_000).toISOString(),
      },
    };
    const expected = clip(expandScheduleMs(wide, { maxRangeDays: 70 }).mergedIntervals, narrow);
    expect(clipped(input)).toEqual(expected);
  }

  // Each run expands two windows across many zones; under full-repo parallel load it can
  // exceed the default 5 s, so it gets an explicit budget.
  it("narrow window = clip of a wide ±3-day window", { timeout: 30_000 }, () => {
    assertProperty(fc.property(request, assertWideClip));
  });

  it.each([
    ["America/Toronto", "1919-03-31T04:35Z", "1919-03-31T05:20Z"],
    ["America/St_Johns", "2006-10-29T02:31Z", "2006-10-29T03:31Z"],
  ])("pins midnight transitions in %s", (timeZone, from, to) => {
    assertWideClip({
      schedule: {
        timeZone,
        rules: ([1, 2, 3, 4, 5, 6, 7] as const).flatMap((weekday) => [
          { weekday, start: "00:00", end: "02:00" },
          { weekday, start: "22:00", end: "24:00" },
        ]),
        overrides: [],
      },
      range: { from, to },
    });
  });
});
