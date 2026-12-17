import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "../../src/internal/temporal.ts";
import { parsePlainDate, parseWallTime } from "../../src/time/local.ts";
import { parseTimeZone } from "../../src/time/zone.ts";
import { assertProperty } from "./config.ts";
import { queryRange, schedule } from "./schedules.ts";
import { instantNearTransition, transitionInstants } from "./transitions.ts";
import { ruleInterval, wallTime } from "./wall-times.ts";
import { scheduleZones, zone } from "./zones.ts";

const firstMs = Date.parse("2020-01-01T00:00:00Z");
const endMs = Date.parse("2031-01-01T00:00:00Z");
const dayMs = 86_400_000;

function nearTransition(ms: number, timeZone: string): boolean {
  return transitionInstants(timeZone).some((transition) => Math.abs(transition - ms) <= 2 * dayMs);
}

describe("zone arbitrary", () => {
  it("covers UTC and exactly the ten shared difficult zones", () => {
    expect([...scheduleZones].sort()).toEqual(
      [
        "UTC",
        "Asia/Kolkata",
        "Asia/Kathmandu",
        "Australia/Lord_Howe",
        "Pacific/Chatham",
        "Pacific/Apia",
        "America/Santiago",
        "America/Sao_Paulo",
        "Europe/London",
        "America/New_York",
        "Australia/Sydney",
      ].sort(),
    );
    expect(new Set(fc.sample(zone, { seed: 5, numRuns: 500 }))).toEqual(new Set(scheduleZones));
    assertProperty(
      fc.property(zone, (value) => {
        expect(scheduleZones).toContain(value);
        expect(parseTimeZone(value)).toBe(value);
      }),
    );
  });
});

describe("precomputed transitions", () => {
  it.each(scheduleZones)("contains ordered actual offset changes for %s", (timeZone) => {
    const instants = transitionInstants(timeZone);
    expect(Object.isFrozen(instants)).toBe(true);
    expect([...instants].sort((a, b) => a - b)).toEqual(instants);
    expect(new Set(instants).size).toBe(instants.length);
    for (const ms of instants) {
      expect(ms).toBeGreaterThanOrEqual(firstMs);
      expect(ms).toBeLessThan(endMs);
      const before = Temporal.Instant.fromEpochMilliseconds(ms - 1).toZonedDateTimeISO(timeZone);
      const after = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(timeZone);
      expect(before.offsetNanoseconds).not.toBe(after.offsetNanoseconds);
    }
  });

  it("includes spring and fall in each cache year for all recurring DST zones", () => {
    for (const timeZone of [
      "America/New_York",
      "Europe/London",
      "Australia/Sydney",
      "Australia/Lord_Howe",
      "Pacific/Chatham",
      "America/Santiago",
    ]) {
      for (let year = 2020; year <= 2030; year++) {
        expect(
          transitionInstants(timeZone).filter((ms) => new Date(ms).getUTCFullYear() === year),
        ).toHaveLength(2);
      }
    }
    expect(transitionInstants("America/New_York")).toContain(Date.parse("2026-03-08T07:00Z"));
    expect(transitionInstants("America/New_York")).toContain(Date.parse("2026-11-01T06:00Z"));
    expect(transitionInstants("Australia/Lord_Howe")).toContain(Date.parse("2026-04-04T15:00Z"));
  });

  it("keeps Apia 2011 as an explicit example outside the cache years", () => {
    const skippedDate = Temporal.PlainDate.from("2011-12-30");
    expect(skippedDate.toZonedDateTime("Pacific/Apia").toPlainDate().toString()).toBe("2011-12-31");
    expect(transitionInstants("Pacific/Apia").length).toBeGreaterThan(0);
    expect(transitionInstants("Pacific/Apia").every((ms) => ms >= firstMs)).toBe(true);
  });
});

describe("instantNearTransition", () => {
  it.each(scheduleZones)("generates bounded canonical UTC ms instants for %s", (timeZone) => {
    assertProperty(
      fc.property(instantNearTransition(timeZone), (value) => {
        expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        const ms = Date.parse(value);
        expect(Number.isInteger(ms)).toBe(true);
        expect((ms >= firstMs && ms < endMs) || nearTransition(ms, timeZone)).toBe(true);
      }),
    );
  });

  it("puts most DST-zone samples within ±48 hours and still explores ordinary dates", () => {
    for (const timeZone of scheduleZones.filter((name) => transitionInstants(name).length > 0)) {
      const samples = fc.sample(instantNearTransition(timeZone), { seed: 2026, numRuns: 1000 });
      const biased = samples.filter((value) => nearTransition(Date.parse(value), timeZone)).length;
      expect(biased).toBeGreaterThan(650);
      expect(biased).toBeLessThan(950);
    }
  });

  it.each(["UTC", "Asia/Kolkata", "Asia/Kathmandu", "America/Sao_Paulo", "Etc/GMT+5"])(
    "uses a bounded fallback for %s without cached transitions",
    (timeZone) => {
      expect(transitionInstants(timeZone)).toEqual([]);
      assertProperty(
        fc.property(instantNearTransition(timeZone), (value) => {
          expect(Date.parse(value)).toBeGreaterThanOrEqual(firstMs);
          expect(Date.parse(value)).toBeLessThan(endMs);
        }),
      );
    },
  );
});

describe("wall-time arbitraries", () => {
  it("generates minute-aligned starts without 24:00", () => {
    assertProperty(
      fc.property(wallTime, (value) => {
        expect(value).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
        expect(parseWallTime(value)).toBe(value);
      }),
    );
  });

  it("generates strictly increasing intervals with end-only 24:00", () => {
    assertProperty(
      fc.property(ruleInterval, ({ start, end }) => {
        expect(parseWallTime(start)).toBe(start);
        expect(parseWallTime(end, { allowEndOfDay: true })).toBe(end);
        expect(start < end).toBe(true);
      }),
    );
    const samples = fc.sample(ruleInterval, { seed: 2026, numRuns: 500 });
    expect(samples).toContainEqual({ start: "00:00", end: "24:00" });
    expect(samples).toContainEqual({ start: "23:59", end: "24:00" });
    expect(samples.some(({ end }) => end < "24:00")).toBe(true);
  });
});

describe("schedule arbitrary", () => {
  it("generates valid bounded weekly rules and unique-date replacement overrides", () => {
    assertProperty(
      fc.property(schedule, (value) => {
        expect(scheduleZones).toContain(value.timeZone);
        expect(value.rules.length).toBeLessThanOrEqual(35);
        for (let weekday = 1; weekday <= 7; weekday++) {
          expect(value.rules.filter((rule) => rule.weekday === weekday).length).toBeLessThanOrEqual(
            5,
          );
        }
        for (const rule of value.rules) expect([1, 2, 3, 4, 5, 6, 7]).toContain(rule.weekday);
        expect(value.overrides.length).toBeLessThanOrEqual(10);
        expect(new Set(value.overrides.map(({ date }) => date)).size).toBe(value.overrides.length);
        for (const override of value.overrides) {
          expect(parsePlainDate(override.date)).toBe(override.date);
          expect(override.intervals.length).toBeLessThanOrEqual(5);
        }
        for (const { start, end } of [
          ...value.rules,
          ...value.overrides.flatMap((o) => o.intervals),
        ]) {
          expect(parseWallTime(start)).toBe(start);
          expect(parseWallTime(end, { allowEndOfDay: true })).toBe(end);
          expect(start < end).toBe(true);
        }
      }),
    );
  });

  it("reaches empty/maximal weekdays, closures and ten-override schedules", () => {
    const samples = fc.sample(schedule, { seed: 5, numRuns: 1000 });
    expect(samples.some(({ rules }) => rules.length === 0)).toBe(true);
    expect(
      samples.some(({ rules }) => rules.filter(({ weekday }) => weekday === 1).length === 5),
    ).toBe(true);
    expect(samples.some(({ overrides }) => overrides.length === 0)).toBe(true);
    expect(samples.some(({ overrides }) => overrides.length === 10)).toBe(true);
    expect(
      samples.some(({ overrides }) => overrides.some(({ intervals }) => intervals.length === 0)),
    ).toBe(true);
  });

  it("biases override dates toward their own zone's transitions", () => {
    const samples = fc.sample(schedule, { seed: 2026, numRuns: 500 });
    let near = 0;
    let total = 0;
    for (const value of samples) {
      const transitions = transitionInstants(value.timeZone);
      if (transitions.length === 0) continue;
      for (const { date } of value.overrides) {
        total++;
        // Local dates within ±48 h are within 3 UTC days of the transition.
        if (transitions.some((ms) => Math.abs(ms - Date.parse(`${date}T00:00:00Z`)) <= 3 * dayMs))
          near++;
      }
    }
    expect(total).toBeGreaterThan(100);
    expect(near / total).toBeGreaterThan(0.6);
  });
});

describe("queryRange", () => {
  it.each(scheduleZones)("generates canonical 1–62 elapsed-day ranges for %s", (timeZone) => {
    assertProperty(
      fc.property(queryRange(timeZone), ({ from, to }) => {
        expect(from).toMatch(/\.\d{3}Z$/);
        expect(to).toMatch(/\.\d{3}Z$/);
        const days = (Date.parse(to) - Date.parse(from)) / dayMs;
        expect(Number.isInteger(days)).toBe(true);
        expect(days).toBeGreaterThanOrEqual(1);
        expect(days).toBeLessThanOrEqual(62);
      }),
    );
  });

  it("includes both range limits and replays combined schedules and queries", () => {
    const arbitrary = schedule.chain((value) =>
      queryRange(value.timeZone).map((range) => ({ schedule: value, range })),
    );
    const samples = fc.sample(arbitrary, { seed: 5, numRuns: 500 });
    expect(samples).toEqual(fc.sample(arbitrary, { seed: 5, numRuns: 500 }));
    const days = samples.map(
      ({ range }) => (Date.parse(range.to) - Date.parse(range.from)) / dayMs,
    );
    expect(days).toContain(1);
    expect(days).toContain(62);
  });
});
