import { expect, it, vi } from "vite-plus/test";
import * as projection from "../../src/availability/project-wall-interval.ts";
import { expandScheduleMs } from "../../src/availability/expand-schedule-ms.ts";
import { expandSchedule } from "../../src/availability/expand-schedule.ts";
import type { Weekday } from "../../src/types/entities.ts";

// Wall-clock bounds are retried: machine load can slow one run, a regression fails all three.
it("CE1 projects duplicate walls once while retaining all source duplicates", { retry: 2 }, () => {
  const spy = vi.spyOn(projection, "projectWallInterval");
  const before = performance.now();
  const result = expandScheduleMs({
    schedule: {
      timeZone: "America/New_York",
      rules: Array.from({ length: 99_999 }, () => ({ weekday: 1, start: "09:00", end: "17:00" })),
      overrides: [],
    },
    range: { from: "2026-01-05T00:00Z", to: "2026-01-06T00:00Z" },
  });
  const calls = spy.mock.calls.length;
  spy.mockRestore();

  expect(calls).toBe(1);
  expect(result.sourceIntervals).toHaveLength(99_999);
  expect(result.sourceIntervals[0]).not.toBe(result.sourceIntervals[1]);
  expect(performance.now() - before).toBeLessThan(1000);
});

it("CE1 rejects exact over-budget weekday work before projection", { retry: 2 }, () => {
  const spy = vi.spyOn(projection, "projectWallInterval");
  const before = performance.now();
  expect(() =>
    expandSchedule({
      schedule: {
        timeZone: "America/New_York",
        rules: Array.from({ length: 11_200 }, (_, i) => ({
          weekday: ((i % 7) + 1) as Weekday,
          start: "09:00",
          end: "17:00",
        })),
        overrides: [],
      },
      range: { from: "2026-01-01T00:00Z", to: "2026-03-04T00:00Z" },
    }),
  ).toThrowError(
    expect.objectContaining({
      details: { reason: "expansion_too_large", value: expect.any(String) },
    }),
  );
  const calls = spy.mock.calls.length;
  spy.mockRestore();

  expect(calls).toBe(0);
  expect(performance.now() - before).toBeLessThan(1000);
});

it("CS1 empty dates consume the expansion work budget", () => {
  expect(() =>
    expandSchedule(
      {
        schedule: { timeZone: "UTC", rules: [], overrides: [] },
        range: { from: "2026-01-01T00:00Z", to: "2026-02-01T00:00Z" },
      },
      { maxIntervals: 10 },
    ),
  ).toThrowError(
    expect.objectContaining({
      details: { reason: "expansion_too_large", value: expect.any(String) },
    }),
  );
});

it("CE3 ignores a padding-only 24:00 interval beyond the needed window", () => {
  expect(
    expandSchedule({
      schedule: {
        timeZone: "UTC",
        rules: [{ weekday: 5, start: "00:00", end: "24:00" }],
        overrides: [],
      },
      range: { from: "9999-12-29T00:00Z", to: "9999-12-30T00:00Z" },
    }),
  ).toEqual({ intervals: [] });
});

it.each(["America/Toronto", "America/Nassau"])(
  "CE2 pins the midnight-spanning gap in %s (1919)",
  (timeZone) => {
    expect(
      expandSchedule({
        schedule: {
          timeZone,
          rules: [
            { weekday: 7, start: "22:00", end: "24:00" },
            { weekday: 1, start: "00:00", end: "02:00" },
          ],
          overrides: [],
        },
        range: { from: "1919-03-30T12:00Z", to: "1919-03-31T12:00Z" },
      }),
    ).toEqual({
      intervals: [
        { startsAt: "1919-03-31T03:00:00.000Z", endsAt: "1919-03-31T04:30:00.000Z" },
        { startsAt: "1919-03-31T05:00:00.000Z", endsAt: "1919-03-31T06:00:00.000Z" },
      ],
    });
  },
);

it.each([
  {
    timeZone: "UTC",
    start: "00:00",
    end: "24:00",
    startsAt: "9999-12-29T12:00:00.000Z",
    endsAt: "9999-12-30T12:00:00.000Z",
  },
  {
    timeZone: "America/New_York",
    start: "23:00",
    end: "23:30",
    startsAt: "9999-12-30T04:00:00.000Z",
    endsAt: "9999-12-30T04:30:00.000Z",
  },
  {
    timeZone: "America/New_York",
    start: "18:00",
    end: "23:30",
    startsAt: "9999-12-29T23:00:00.000Z",
    endsAt: "9999-12-30T04:30:00.000Z",
  },
])(
  "CE3 retains needed coverage before boundary padding: $timeZone $start–$end",
  ({ timeZone, start, end, startsAt, endsAt }) => {
    expect(
      expandSchedule({
        schedule: {
          timeZone,
          rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({ weekday, start, end })),
          overrides: [],
        },
        range: { from: "9999-12-29T12:00Z", to: "9999-12-30T12:00Z" },
      }),
    ).toEqual({ intervals: [{ startsAt, endsAt }] });
  },
);
