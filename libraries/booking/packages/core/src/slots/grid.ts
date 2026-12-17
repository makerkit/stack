import type { ScheduleSource } from "../availability/expand-schedule-ms.ts";
import { BookingError } from "../errors.ts";
import { describeInput } from "../time/validation.ts";
import type { IntervalMs } from "../types/time.ts";

/** Validated source grids, start-query bounds and the pre-deduplication work cap. */
export interface SlotGridInput {
  sourceIntervals: readonly ScheduleSource[];
  range: IntervalMs;
  slotIntervalMs: number;
  maxCandidates: number;
}

/**
 * Enumerates sorted, distinct starts from every original source anchor in elapsed
 * milliseconds. Query clipping never establishes an anchor. Counts in-query
 * attempts before deduplication and throws VALIDATION_FAILED/candidates_too_large
 * before exceeding the cap; accepts validated state and never mutates it.
 */
export function enumerateSlotStarts(input: SlotGridInput): number[] {
  const starts = new Set<number>();
  let attempts = 0;
  for (const source of input.sourceIntervals) {
    const anchorMs = source.anchorMs ?? source.startMs;
    const earliest = Math.max(input.range.startMs, source.startMs);
    const firstStep = Math.ceil((earliest - anchorMs) / input.slotIntervalMs);
    let startMs = anchorMs + firstStep * input.slotIntervalMs;
    const endMs = Math.min(source.endMs, input.range.endMs);
    while (startMs < endMs) {
      if (attempts >= input.maxCandidates) {
        throw new BookingError("VALIDATION_FAILED", "Slot candidate budget exceeded", {
          details: { reason: "candidates_too_large", value: describeInput(attempts + 1) },
        });
      }
      attempts += 1;
      starts.add(startMs);
      // Avoid unnecessary arithmetic past the source/query end, even for huge steps.
      if (input.slotIntervalMs >= endMs - startMs) break;
      startMs += input.slotIntervalMs;
    }
  }
  return [...starts].sort((a, b) => a - b);
}
