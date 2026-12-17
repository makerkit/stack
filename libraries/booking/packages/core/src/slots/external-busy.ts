import type { IntervalMs } from "../types/time.ts";
import { findBlockedConflict } from "./blocked.ts";

/**
 * Finds an external conflict with the complete, already buffered candidate range.
 * Validate external input with validateSlotInput and normalize it once with
 * prepareBlockedRanges before calling this internal seam. Lookup is O(log n),
 * uses half-open bounds and never adds padding to either argument. Omitted and
 * empty external snapshots are equivalent; neither argument is mutated.
 * A conflict maps to SLOT_UNAVAILABLE/external_busy_overlap in candidate
 * evaluation, after stored conflicts. This helper is absent from root exports.
 */
export function findExternalBusyConflict(
  candidate: IntervalMs,
  prepared: readonly IntervalMs[] = [],
): IntervalMs | undefined {
  return findBlockedConflict(candidate, prepared);
}
