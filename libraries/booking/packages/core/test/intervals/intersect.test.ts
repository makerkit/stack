import { describe, expect, it } from "vite-plus/test";
import { clip, intersect } from "../../src/intervals/intersect.ts";
import type { MsRange } from "../../src/intervals/merge.ts";

const range = (startMs: number, endMs: number): MsRange => ({ startMs, endMs });
const hour = 60 * 60_000;

describe("intersect", () => {
  it("C16 / EC010: [09–10] ∩ [10–11] is empty", () => {
    const a = [range(9 * hour, 10 * hour)];
    const b = [range(10 * hour, 11 * hour)];
    expect(intersect(a, b)).toEqual([]);
    expect(intersect(b, a)).toEqual([]);
  });

  it("returns partial, nested and identical overlaps", () => {
    expect(intersect([range(0, 10)], [range(5, 15)])).toEqual([range(5, 10)]);
    expect(intersect([range(0, 10)], [range(2, 4)])).toEqual([range(2, 4)]);
    expect(intersect([range(0, 10)], [range(0, 10)])).toEqual([range(0, 10)]);
  });

  it("sweeps multiple ranges on both sides while preserving gaps", () => {
    expect(
      intersect([range(0, 4), range(6, 10), range(12, 20)], [range(2, 8), range(9, 14)]),
    ).toEqual([range(2, 4), range(6, 8), range(9, 10), range(12, 14)]);
    expect(intersect([range(0, 2), range(6, 8)], [range(3, 5)])).toEqual([]);
  });

  it("EC009 D5: normalizes unsorted, overlapping, adjacent and zero-length inputs", () => {
    expect(
      intersect(
        [range(4, 8), range(0, 3), range(2, 5), range(1, 1)],
        [range(6, 10), range(2, 6), range(3, 4), range(5, 5)],
      ),
    ).toEqual([range(2, 8)]);
  });

  it("returns empty results for empty inputs or only zero-length ranges", () => {
    expect(intersect([], [])).toEqual([]);
    expect(intersect([], [range(0, 1)])).toEqual([]);
    expect(intersect([range(0, 1)], [])).toEqual([]);
    expect(intersect([range(1, 1)], [range(0, 2)])).toEqual([]);
  });

  it("validates both inputs even when the other list is empty", () => {
    expect(() => intersect([range(2, 1)], [])).toThrow(Error);
    expect(() => intersect([], [range(0, Infinity)])).toThrow(Error);
  });
});

describe("clip", () => {
  it("cuts ranges at both window ends and keeps interior gaps", () => {
    expect(clip([range(0, 4), range(6, 10)], range(2, 8))).toEqual([range(2, 4), range(6, 8)]);
  });

  it("accepts a zero-length window and validates it even with no ranges", () => {
    expect(clip([range(0, 10)], range(5, 5))).toEqual([]);
    expect(clip([], range(5, 5))).toEqual([]);
    expect(() => clip([], range(2, 1))).toThrow(Error);
    expect(() => clip([range(2, 1)], range(5, 5))).toThrow(Error);
  });

  it("preserves both input lists and the window, with independent output objects", () => {
    const a = Object.freeze([Object.freeze(range(6, 10)), Object.freeze(range(0, 4))]);
    const b = Object.freeze([Object.freeze(range(2, 8))]);
    const window = Object.freeze(range(2, 8));
    const beforeA = a.map((r) => ({ ...r }));
    const beforeB = b.map((r) => ({ ...r }));
    const beforeWindow = { ...window };
    const intersection = intersect(a, b);
    const clipped = clip(a, window);
    expect(intersection).toEqual([range(2, 4), range(6, 8)]);
    expect(clipped).toEqual(intersection);
    for (const output of [...intersection, ...clipped]) {
      for (const input of [...a, ...b, window]) expect(output).not.toBe(input);
      output.endMs += 1;
    }
    expect(a).toEqual(beforeA);
    expect(b).toEqual(beforeB);
    expect(window).toEqual(beforeWindow);
  });
});
