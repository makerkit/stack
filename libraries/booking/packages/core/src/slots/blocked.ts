import { merge } from "../intervals/merge.ts";
import type { IntervalMs } from "../types/time.ts";
import type { SlotBlockedRange } from "./contracts.ts";

/**
 * Copies, sorts and merges already validated stored allocation bounds once per
 * snapshot. Bounds already include historical buffers; no configuration is read
 * and no padding is added. Call validateSlotInput before this internal seam.
 */
export function prepareBlockedRanges(ranges: readonly SlotBlockedRange[]): IntervalMs[] {
  return merge(ranges);
}

/**
 * Finds the first overlapping normalized stored range in O(log n), or undefined.
 * The candidate is its complete, already buffered, nonempty validated range;
 * prepared ranges must come from prepareBlockedRanges. Touching bounds are free.
 * Availability containment is separate: buffers may extend beyond working hours.
 * Neither argument is mutated. This seam is internal, absent from root exports.
 */
export function findBlockedConflict(
  candidate: IntervalMs,
  prepared: readonly IntervalMs[],
): IntervalMs | undefined {
  let low = 0;
  let high = prepared.length;
  // Merged ranges have strictly increasing ends, so skip every range ending
  // at or before the candidate start without rescanning the snapshot.
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    const range = prepared[middle]!;
    if (range.endMs <= candidate.startMs) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const range = prepared[low];
  return range !== undefined && range.startMs < candidate.endMs ? range : undefined;
}
