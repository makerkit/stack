import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { merge, overlaps } from "../../src/intervals/merge.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { msRangeArb, msRangesArb } from "../arbitraries/ranges.ts";

describe("interval merge properties", () => {
  it("P1: merge is idempotent, sorted, non-empty, disjoint and without adjacency", () => {
    assertProperty(
      fc.property(msRangesArb, (ranges) => {
        const output = merge(ranges);
        expect(merge(output)).toEqual(output);
        let previousEnd = -Infinity;
        for (const range of output) {
          expect(range.startMs).toBeLessThan(range.endMs);
          expect(previousEnd).toBeLessThan(range.startMs);
          previousEnd = range.endMs;
        }
      }),
    );
  });

  it("P2: merge preserves half-open point coverage", () => {
    assertProperty(
      fc.property(msRangesArb, fc.integer({ min: -25, max: 25 }), (ranges, point) => {
        const coveredBefore = ranges.some((r) => r.startMs <= point && point < r.endMs);
        const coveredAfter = merge(ranges).some((r) => r.startMs <= point && point < r.endMs);
        expect(coveredAfter).toBe(coveredBefore);
      }),
    );
  });

  it("P5: touching ranges never overlap", () => {
    assertProperty(
      fc.property(msRangeArb, fc.integer({ min: 1, max: 40 }), (range, length) => {
        const next = { startMs: range.endMs, endMs: range.endMs + length };
        expect(overlaps(range, next)).toBe(false);
        expect(overlaps(next, range)).toBe(false);
      }),
    );
  });
});
