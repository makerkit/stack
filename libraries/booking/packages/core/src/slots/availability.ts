import { expandSlotScheduleMs } from "../availability/expand-schedule-ms.ts";
import type { ExpandedScheduleMs } from "../availability/expand-schedule-ms.ts";
import { fromEpochMs } from "../time/instant.ts";
import type { IntervalMs } from "../types/time.ts";
import type { PreparedSlotInput } from "./validate-input.ts";

/**
 * Expands validated slot state toward query end plus elapsed booking duration.
 * The original query alone consumes maxRangeDays; the complete lookahead and
 * calendar padding consume the unchanged projection and visited-date budgets.
 * Lookahead preflights the minimum remaining dates against the cumulative budget,
 * then advances in bounded date chunks until coverage ends or the target is met.
 * Preserves source anchors and merged coverage without clipping public expansion.
 * Unsupported lookahead/padding throws VALIDATION_FAILED/out_of_range.
 */
export function prepareSlotAvailability(input: PreparedSlotInput): ExpandedScheduleMs {
  // A start just before the query end still needs coverage for its whole booking.
  const expansionEndMs = input.range.endMs + input.durationMs;

  return expandSlotScheduleMs(
    {
      schedule: input.schedule,
      range: { from: fromEpochMs(input.range.startMs), to: fromEpochMs(input.range.endMs) },
    },
    { maxRangeDays: input.limits.maxRangeDays, maxIntervals: input.limits.maxIntervals },
    expansionEndMs,
  );
}

/**
 * Tests whether a validated nonempty booked range fits one sorted merged
 * availability interval. An end equal to coverage end fits (half-open bounds).
 * Buffers do not participate. Binary search keeps repeated candidate checks bounded.
 */
export function isBookedRangeAvailable(input: {
  bookedRange: IntervalMs;
  mergedIntervals: readonly IntervalMs[];
}): boolean {
  const { bookedRange, mergedIntervals } = input;

  // Find the first interval starting after the booked start; the one before it
  // is the only interval that can contain the booked range.
  let low = 0;
  let high = mergedIntervals.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (mergedIntervals[middle]!.startMs <= bookedRange.startMs) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const containing = mergedIntervals[low - 1];
  return containing !== undefined && bookedRange.endMs <= containing.endMs;
}
