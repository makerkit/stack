import { describe, expect, it } from "vite-plus/test";
import type { MsRange } from "../../src/intervals/merge.ts";
import { subtract } from "../../src/intervals/subtract.ts";
import { toEpochMs } from "../../src/time/instant.ts";

function range(startMs: number, endMs: number): MsRange {
  return { startMs, endMs };
}

function instantRange(start: string, end: string): MsRange {
  return range(toEpochMs(start), toEpochMs(end));
}

describe("subtract", () => {
  it("C13: removes morning busy ranges with exact remaining endpoints", () => {
    const at = (time: string) => toEpochMs(`2026-12-01T${time}:00Z`);
    expect(
      subtract(
        [range(at("04:00"), at("12:00"))],
        [range(at("04:00"), at("04:15")), range(at("04:45"), at("05:00"))],
      ),
    ).toEqual([range(at("04:15"), at("04:45")), range(at("05:00"), at("12:00"))]);
  });

  it("C14: covering the middle day never stretches neighbouring days", () => {
    const first = instantRange("2026-12-01T04:00:00Z", "2026-12-01T12:00:00Z");
    const middle = instantRange("2026-12-02T04:00:00Z", "2026-12-02T12:00:00Z");
    const last = instantRange("2026-12-03T04:00:00Z", "2026-12-03T12:00:00Z");
    expect(
      subtract(
        [first, middle, last],
        [instantRange("2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z")],
      ),
    ).toEqual([first, last]);
  });

  it("C15 / EC011: UTC and Kolkata offsets describe identical busy time", () => {
    const from = [instantRange("2026-12-01T08:00:00Z", "2026-12-01T12:00:00Z")];
    const utc = [instantRange("2026-12-01T09:00:00Z", "2026-12-01T10:00:00Z")];
    const kolkata = [instantRange("2026-12-01T14:30:00+05:30", "2026-12-01T15:30:00+05:30")];
    expect(subtract(from, utc)).toEqual([
      instantRange("2026-12-01T08:00:00Z", "2026-12-01T09:00:00Z"),
      instantRange("2026-12-01T10:00:00Z", "2026-12-01T12:00:00Z"),
    ]);
    expect(subtract(from, kolkata)).toEqual(subtract(from, utc));
  });

  it("D5 / EC009: zero-length busy ranges remove nothing", () => {
    expect(subtract([range(0, 10)], [range(0, 0), range(5, 5), range(10, 10)])).toEqual([
      range(0, 10),
    ]);
    expect(subtract([range(5, 5)], [range(0, 10)])).toEqual([]);
  });

  it("C16 / EC010: busy ranges touching either edge remove nothing", () => {
    expect(subtract([range(0, 10)], [range(-5, 0), range(10, 15)])).toEqual([range(0, 10)]);
  });

  it("keeps availability when busy ranges are outside it", () => {
    expect(subtract([range(0, 10)], [range(-10, -5), range(15, 20)])).toEqual([range(0, 10)]);
  });

  it("splits availability around an interior busy range", () => {
    expect(subtract([range(0, 10)], [range(3, 7)])).toEqual([range(0, 3), range(7, 10)]);
  });

  it("merges unsorted, overlapping and adjacent inputs before subtracting", () => {
    expect(
      subtract(
        [range(10, 20), range(0, 5), range(5, 12)],
        [range(8, 10), range(3, 6), range(6, 9)],
      ),
    ).toEqual([range(0, 3), range(10, 20)]);
  });

  it("retains a busy range spanning several availability ranges", () => {
    expect(subtract([range(0, 10), range(20, 30), range(40, 50)], [range(5, 45)])).toEqual([
      range(0, 5),
      range(45, 50),
    ]);
    expect(subtract([range(0, 10)], [range(-5, 15)])).toEqual([]);
  });

  it("handles empty inputs", () => {
    expect(subtract([], [])).toEqual([]);
    expect(subtract([], [range(0, 10)])).toEqual([]);
    expect(subtract([range(0, 10)], [])).toEqual([range(0, 10)]);
  });

  it("never mutates inputs or aliases their ranges", () => {
    const from = Object.freeze([Object.freeze(range(10, 20)), Object.freeze(range(0, 10))]);
    const busy = Object.freeze([Object.freeze(range(5, 15))]);
    const result = subtract(from, busy);
    expect(result).toEqual([range(0, 5), range(15, 20)]);
    expect(from).toEqual([range(10, 20), range(0, 10)]);
    expect(busy).toEqual([range(5, 15)]);
    expect(subtract(from, [])[0]).not.toBe(from[0]);
    const untouched = [range(0, 10)];
    expect(subtract(untouched, [])[0]).not.toBe(untouched[0]);
  });

  it.each([range(10, 0), range(0.5, 10), range(0, Infinity), range(NaN, 10)])(
    "rejects invalid internal ranges in either input: %j",
    (invalid) => {
      expect(() => subtract([invalid], [])).toThrow(Error);
      expect(() => subtract([], [invalid])).toThrow(Error);
    },
  );
});
