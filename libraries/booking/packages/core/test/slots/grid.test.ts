import { describe, expect, it } from "vite-plus/test";
import { enumerateSlotStarts } from "../../src/slots/grid.ts";
import { fromEpochMs } from "../../src/time/instant.ts";
import { availableStarts, request } from "./us002-helpers.ts";

function hours(intervals: { start: string; end: string }[], duration: number, step = duration) {
  const input = request();
  input.schedule.overrides = [{ date: "2026-06-01", intervals }];
  input.bookingType.durationMinutes = duration;
  input.bookingType.slotIntervalMinutes = step;
  return availableStarts(input).map((ms) => fromEpochMs(ms).slice(11, 16));
}

describe("source-anchored grids (ADR-0005)", () => {
  it("C18: a midday query over full-day hours retains the hourly grid", () => {
    const input = request({ range: { from: "2026-06-01T11:59:59Z", to: "2026-06-02T00:00Z" } });
    input.schedule.overrides = [
      { date: "2026-06-01", intervals: [{ start: "00:00", end: "24:00" }] },
    ];
    expect(availableStarts(input).map((ms) => fromEpochMs(ms).slice(11, 16))).toEqual(
      Array.from({ length: 12 }, (_, i) => `${i + 12}:00`),
    );
  });

  it("C20: interval, rather than duration, controls the step", () => {
    expect(hours([{ start: "00:00", end: "24:00" }], 30, 60)).toHaveLength(24);
  });

  it("C21/D1: overlapping grids deduplicate against merged coverage", () => {
    expect(
      hours(
        [
          { start: "11:00", end: "12:00" },
          { start: "11:20", end: "12:40" },
        ],
        20,
      ),
    ).toEqual(["11:00", "11:20", "11:40", "12:00", "12:20"]);
  });

  it("C22/D1: both 45-minute source grids survive merge and source reordering", () => {
    const intervals = [
      { start: "11:00", end: "13:00" },
      { start: "11:15", end: "13:00" },
    ];
    expect(hours(intervals, 45)).toEqual(["11:00", "11:15", "11:45", "12:00"]);
    expect(hours([...intervals].reverse(), 45)).toEqual(hours(intervals, 45));
  });

  it("C23/D1: Kolkata's source anchor remains 07:30, independent of viewer alignment", () => {
    const input = request();
    input.schedule.timeZone = "Asia/Kolkata";
    input.schedule.overrides = [
      { date: "2026-06-01", intervals: [{ start: "07:30", end: "09:30" }] },
    ];
    expect(availableStarts(input).map(fromEpochMs)).toEqual([
      "2026-06-01T02:00:00.000Z",
      "2026-06-01T03:00:00.000Z",
    ]);
  });

  it("C24: an irregular 07:22 anchor is never rounded", () => {
    expect(hours([{ start: "07:22", end: "08:00" }], 8)).toEqual([
      "07:22",
      "07:30",
      "07:38",
      "07:46",
    ]);
  });

  it("C25: 40-minute stepping includes the exact fitting last slot", () => {
    expect(hours([{ start: "09:00", end: "11:00" }], 40)).toEqual(["09:00", "09:40", "10:20"]);
  });

  it("C33/D1/D2: a two-hour step with a 30-minute duration retains the source anchor", () => {
    expect(hours([{ start: "04:00", end: "12:30" }], 30, 120)).toEqual([
      "04:00",
      "06:00",
      "08:00",
      "10:00",
      "12:00",
    ]);
  });

  it("skips sources outside the query and excludes both source and query ends", () => {
    expect(
      enumerateSlotStarts({
        sourceIntervals: [
          { startMs: 20, endMs: 30 },
          { startMs: 0, endMs: 10 },
        ],
        range: { startMs: 3, endMs: 9 },
        slotIntervalMs: 3,
        maxCandidates: 2,
      }),
    ).toEqual([3, 6]);
    expect(
      enumerateSlotStarts({
        sourceIntervals: [],
        range: { startMs: 0, endMs: 10 },
        slotIntervalMs: 1,
        maxCandidates: 1,
      }),
    ).toEqual([]);
  });

  it("counts duplicate candidate attempts before deduplication, with no partial output", () => {
    const input = {
      sourceIntervals: Object.freeze([
        Object.freeze({ startMs: 0, endMs: 10 }),
        Object.freeze({ startMs: 0, endMs: 10 }),
      ]),
      range: Object.freeze({ startMs: 0, endMs: 10 }),
      slotIntervalMs: 5,
      maxCandidates: 4,
    };
    expect(enumerateSlotStarts(input)).toEqual([0, 5]);
    expect(() => enumerateSlotStarts({ ...input, maxCandidates: 3 })).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "candidates_too_large", value: "4" },
      }),
    );
  });
});
