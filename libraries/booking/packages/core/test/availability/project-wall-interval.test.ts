import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { projectWallInterval } from "../../src/availability/project-wall-interval.ts";
import type { MsRange } from "../../src/intervals/merge.ts";
import { toEpochMs } from "../../src/time/instant.ts";

describe("projectWallInterval (DEC005; ADR-0002; I5/I10)", () => {
  it.each([
    {
      name: "ordinary UTC endpoints",
      date: "2026-01-12",
      timeZone: "UTC",
      interval: { start: "09:00", end: "17:00" },
      start: "2026-01-12T09:00:00.000Z",
      end: "2026-01-12T17:00:00.000Z",
    },
    {
      name: "N3 Kathmandu fractional-hour offset",
      date: "2026-01-12",
      timeZone: "Asia/Kathmandu",
      interval: { start: "09:00", end: "10:00" },
      start: "2026-01-12T03:15:00.000Z",
      end: "2026-01-12T04:15:00.000Z",
    },
    {
      name: "N1/EC010 gap start shifts by one hour rather than clamping",
      date: "2026-03-08",
      timeZone: "America/New_York",
      interval: { start: "02:30", end: "04:00" },
      start: "2026-03-08T07:30:00.000Z",
      end: "2026-03-08T08:00:00.000Z",
    },
    {
      name: "N1/EC011 both endpoints inside the gap retain their duration",
      date: "2026-03-08",
      timeZone: "America/New_York",
      interval: { start: "02:10", end: "02:40" },
      start: "2026-03-08T07:10:00.000Z",
      end: "2026-03-08T07:40:00.000Z",
    },
    {
      name: "N1 compatible mapping also shifts an end inside the gap",
      date: "2026-03-08",
      timeZone: "America/New_York",
      interval: { start: "01:30", end: "02:30" },
      start: "2026-03-08T06:30:00.000Z",
      end: "2026-03-08T07:30:00.000Z",
    },
    {
      name: "N2/EC012 both ambiguous endpoints use the earlier occurrence",
      date: "2026-11-01",
      timeZone: "America/New_York",
      interval: { start: "01:10", end: "01:40" },
      start: "2026-11-01T05:10:00.000Z",
      end: "2026-11-01T05:40:00.000Z",
    },
    {
      name: "N2/EC012 midnight through 03:00 spans four elapsed hours",
      date: "2026-11-01",
      timeZone: "America/New_York",
      interval: { start: "00:00", end: "03:00" },
      start: "2026-11-01T04:00:00.000Z",
      end: "2026-11-01T08:00:00.000Z",
    },
    {
      name: "N4/EC014 24:00 resolves the next date's missing midnight to start of day",
      date: "2026-09-05",
      timeZone: "America/Santiago",
      interval: { start: "23:00", end: "24:00" },
      start: "2026-09-06T03:00:00.000Z",
      end: "2026-09-06T04:00:00.000Z",
    },
    {
      name: "N4/EC015 partial interval on Apia's skipped nominal date shifts by 24 hours",
      date: "2011-12-30",
      timeZone: "Pacific/Apia",
      interval: { start: "09:00", end: "10:00" },
      start: "2011-12-30T19:00:00.000Z",
      end: "2011-12-30T20:00:00.000Z",
    },
  ])("$name", ({ date, timeZone, interval, start, end }) => {
    expect(projectWallInterval({ date, timeZone, interval })).toEqual({
      startMs: toEpochMs(start),
      endMs: toEpochMs(end),
    });
  });

  it.each([
    ["equal mapped endpoints", "02:00", "03:00"],
    ["inverted mapped endpoints", "02:30", "03:00"],
  ])("N1/EC011 drops %s", (_name, start, end) => {
    expect(
      projectWallInterval({
        date: "2026-03-08",
        timeZone: "America/New_York",
        interval: { start, end },
      }),
    ).toBeNull();
  });

  it("N4/EC015 drops full-day coverage on Apia's skipped date", () => {
    expect(
      projectWallInterval({
        date: "2011-12-30",
        timeZone: "Pacific/Apia",
        interval: { start: "00:00", end: "24:00" },
      }),
    ).toBeNull();
  });

  it.each([
    ["2026-01-12", "UTC", "2026-01-12T00:00:00.000Z", "2026-01-13T00:00:00.000Z", 24],
    ["2026-03-08", "America/New_York", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", 23],
    ["2026-11-01", "America/New_York", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", 25],
    [
      "2026-10-04",
      "Australia/Lord_Howe",
      "2026-10-03T13:30:00.000Z",
      "2026-10-04T13:00:00.000Z",
      23.5,
    ],
    [
      "2026-04-05",
      "Australia/Lord_Howe",
      "2026-04-04T13:00:00.000Z",
      "2026-04-05T13:30:00.000Z",
      24.5,
    ],
    ["2026-09-06", "America/Santiago", "2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z", 23],
    ["2026-12-31", "UTC", "2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z", 24],
  ] as const)("N1/N2/EC013 full day %s in %s", (date, timeZone, start, end, hours) => {
    const result = projectWallInterval({
      date,
      timeZone,
      interval: { start: "00:00", end: "24:00" },
    });
    expect(result).toEqual({ startMs: toEpochMs(start), endMs: toEpochMs(end) });
    expect(result!.endMs - result!.startMs).toBe(hours * 3_600_000);
  });

  it("preserves frozen inputs and returns independent millisecond objects", () => {
    const input = Object.freeze({
      date: "2026-01-12",
      timeZone: "UTC",
      interval: Object.freeze({ start: "09:00", end: "17:00" }),
    });
    const result = projectWallInterval(input);
    const repeated = projectWallInterval(input);
    expectTypeOf(result).toEqualTypeOf<MsRange | null>();
    expect(repeated).toEqual(result);
    expect(repeated).not.toBe(result);
    expect(input).toEqual({
      date: "2026-01-12",
      timeZone: "UTC",
      interval: { start: "09:00", end: "17:00" },
    });
  });
});
