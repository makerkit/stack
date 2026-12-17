import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { clip, intersect } from "../../src/intervals/intersect.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { msRangeArb, msRangesArb } from "../arbitraries/ranges.ts";

describe("interval intersection properties", () => {
  it("P4: intersection is commutative", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, (a, b) => {
        expect(intersect(a, b)).toEqual(intersect(b, a));
      }),
    );
  });

  it("P4: intersection is associative", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, msRangesArb, (a, b, c) => {
        expect(intersect(intersect(a, b), c)).toEqual(intersect(a, intersect(b, c)));
      }),
    );
  });

  it("P4: point coverage is exactly the coverage shared by both inputs", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, fc.integer({ min: -25, max: 25 }), (a, b, point) => {
        const coveredA = a.some((r) => r.startMs <= point && point < r.endMs);
        const coveredB = b.some((r) => r.startMs <= point && point < r.endMs);
        const coveredResult = intersect(a, b).some((r) => r.startMs <= point && point < r.endMs);
        expect(coveredResult).toBe(coveredA && coveredB);
      }),
    );
  });

  it("P4: results are sorted, non-empty, disjoint and non-touching", () => {
    assertProperty(
      fc.property(msRangesArb, msRangesArb, (a, b) => {
        let previousEnd = -Infinity;
        for (const range of intersect(a, b)) {
          expect(range.startMs).toBeLessThan(range.endMs);
          expect(previousEnd).toBeLessThan(range.startMs);
          previousEnd = range.endMs;
        }
      }),
    );
  });

  it("clip equals intersection with its window", () => {
    assertProperty(
      fc.property(msRangesArb, msRangeArb, (ranges, window) => {
        expect(clip(ranges, window)).toEqual(intersect(ranges, [window]));
      }),
    );
  });
});
