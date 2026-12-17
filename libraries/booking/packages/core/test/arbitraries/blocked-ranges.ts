import * as fc from "fast-check";
import type { SlotBlockedRange } from "../../src/slots/contracts.ts";
import { msRangeArb } from "./ranges.ts";

/** Nonempty busy bounds around a fixed date, with shared/touching endpoints. */
export const blockedRange: fc.Arbitrary<SlotBlockedRange> = msRangeArb.map(
  ({ startMs, endMs }) => ({
    startMs: 1_796_083_200_000 + startMs * 60_000,
    endMs: 1_796_083_200_000 + endMs * 60_000,
  }),
);

/** Unsorted stored bounds with overlapping and duplicate entries allowed. */
export const blockedRanges: fc.Arbitrary<SlotBlockedRange[]> = fc.array(blockedRange, {
  maxLength: 30,
});
