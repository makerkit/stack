import * as fc from "fast-check";
import type { MsRange } from "../../src/intervals/merge.ts";

const gridPointArb = fc.integer({ min: -20, max: 20 });

/** Bounded integer ms ranges, including empties, on a small grid of shared endpoints. */
export const msRangeOrEmptyArb: fc.Arbitrary<MsRange> = fc
  .tuple(gridPointArb, gridPointArb)
  .map(([a, b]) => ({ startMs: Math.min(a, b), endMs: Math.max(a, b) }));

/** Non-empty bounded integer ms ranges on the same grid. */
export const msRangeArb: fc.Arbitrary<MsRange> = msRangeOrEmptyArb.filter(
  (range) => range.startMs < range.endMs,
);

/** Zero to twenty ranges with frequent shared, touching, and overlapping grid endpoints. */
export const msRangesArb: fc.Arbitrary<MsRange[]> = fc.array(msRangeOrEmptyArb, {
  minLength: 0,
  maxLength: 20,
});
