import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { intersect } from "../../src/intervals/intersect.ts";
import { merge } from "../../src/intervals/merge.ts";
import { subtract } from "../../src/intervals/subtract.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { msRangesArb } from "../arbitraries/ranges.ts";

describe("interval subtraction properties", () => {
  it("P3: point coverage is precisely from minus busy (subset and disjointness)", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, (from, busy) => {
        const result = subtract(from, busy);
        // Exhaust the arbitrary's endpoint grid, including half-ms interior points.
        for (let point = -21; point <= 21; point += 0.5) {
          const inFrom = from.some((r) => r.startMs <= point && point < r.endMs);
          const inBusy = busy.some((r) => r.startMs <= point && point < r.endMs);
          const inResult = result.some((r) => r.startMs <= point && point < r.endMs);
          expect(inResult).toBe(inFrom && !inBusy);
        }
      }),
    );
  });

  it("P3: subtraction and intersection reconstruct the merged input", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, (a, b) => {
        expect(merge([...subtract(a, b), ...intersect(a, b)])).toEqual(merge(a));
      }),
    );
  });

  it("P3: results are merged, sorted, non-empty, disjoint and non-touching", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, (a, b) => {
        const result = subtract(a, b);
        expect(result).toEqual(merge(result));
        let previousEnd = -Infinity;
        for (const r of result) {
          expect(r.startMs).toBeLessThan(r.endMs);
          expect(previousEnd).toBeLessThan(r.startMs);
          previousEnd = r.endMs;
        }
      }),
    );
  });
});
