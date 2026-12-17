import { describe, expect, it } from "vite-plus/test";
import type { MsRange } from "../../src/intervals/merge.ts";
import { assertRange, merge, overlaps } from "../../src/intervals/merge.ts";

const minuteMs = 60_000;
const at = (hour: number, minute = 0): number => (hour * 60 + minute) * minuteMs;
const range = (startMs: number, endMs: number): MsRange => ({ startMs, endMs });

describe("assertRange", () => {
  it("allows finite integer endpoints, including negative and zero-length ranges", () => {
    expect(() => assertRange(range(-5, 0))).not.toThrow();
    expect(() => assertRange(range(0, 0))).not.toThrow();
  });

  it.each([
    range(NaN, 1),
    range(0, NaN),
    range(1.5, 2),
    range(0, 1.5),
    range(Infinity, Infinity),
    range(0, Infinity),
    range(-Infinity, 0),
    range(0, -Infinity),
    range(2, 1),
  ])("rejects invalid endpoints with a plain programmer Error: %j", (invalid) => {
    try {
      assertRange(invalid);
      expect.unreachable("invalid range accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    }
  });
});

describe("merge and overlaps", () => {
  it("C16: [09–10] and [10–11] never overlap, but merge joins them", () => {
    const a = range(at(9), at(10));
    const b = range(at(10), at(11));
    expect(overlaps(a, b)).toBe(false);
    expect(overlaps(b, a)).toBe(false);
    expect(merge([b, a])).toEqual([range(at(9), at(11))]);
  });

  it("C37: a 09:30 slot does not overlap busy 09:00–09:30", () => {
    expect(overlaps(range(at(9, 30), at(10)), range(at(9), at(9, 30)))).toBe(false);
  });

  it("C37: a 09:00 slot overlaps busy 09:00–09:15", () => {
    expect(overlaps(range(at(9), at(9, 30)), range(at(9), at(9, 15)))).toBe(true);
  });

  it("C37 D5 / EC009: zero-length busy ranges never overlap and are dropped", () => {
    const slot = range(at(9), at(10));
    for (const point of [at(8), at(9), at(9, 30), at(10), at(11)]) {
      const empty = range(point, point);
      expect(overlaps(slot, empty)).toBe(false);
      expect(overlaps(empty, slot)).toBe(false);
      expect(overlaps(empty, empty)).toBe(false);
      expect(merge([empty, slot])).toEqual([slot]);
    }
  });

  it("merges unsorted, nested and duplicate ranges while retaining gaps", () => {
    expect(merge([range(8, 12), range(2, 6), range(0, 4), range(1, 3), range(0, 4)])).toEqual([
      range(0, 6),
      range(8, 12),
    ]);
    expect(overlaps(range(0, 2), range(3, 4))).toBe(false);
    expect(overlaps(range(3, 4), range(0, 2))).toBe(false);
  });

  it("returns an empty list for empty input or only empty ranges", () => {
    expect(merge([])).toEqual([]);
    expect(merge([range(2, 2), range(0, 0)])).toEqual([]);
  });

  it("preserves input order and endpoints and returns independent new objects", () => {
    const input = Object.freeze([
      Object.freeze(range(4, 6)),
      Object.freeze(range(0, 2)),
      Object.freeze(range(1, 5)),
      Object.freeze(range(10, 12)),
    ]);
    const before = input.map((r) => ({ ...r }));
    const output = merge(input);
    expect(output).toEqual([range(0, 6), range(10, 12)]);
    expect(input).toEqual(before);
    for (const merged of output) {
      for (const original of input) expect(merged).not.toBe(original);
      merged.endMs += 1;
    }
    expect(input).toEqual(before);
  });

  it("validates every merge input and both overlap operands, even after an empty range", () => {
    const empty = range(0, 0);
    const invalid = range(2, 1);
    expect(() => merge([empty, invalid])).toThrow(Error);
    expect(() => overlaps(invalid, empty)).toThrow(Error);
    expect(() => overlaps(empty, invalid)).toThrow(Error);
  });
});
