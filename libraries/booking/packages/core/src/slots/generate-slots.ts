import type { Slot } from "../types/entities.ts";
import { fromEpochMs } from "../time/instant.ts";
import type { GenerateSlotsInput, GenerateSlotsOptions, GenerateSlotsResult } from "./contracts.ts";
import { prepareSlotAvailability } from "./availability.ts";
import { prepareBlockedRanges } from "./blocked.ts";
import { getRollingWindowEndMs } from "./booking-window.ts";
import { evaluateSlotCandidate } from "./evaluate-candidate.ts";
import { enumerateSlotStarts } from "./grid.ts";
import { validateSlotInput } from "./validate-input.ts";
import type { PreparedSlotInput } from "./validate-input.ts";

/**
 * Generates sorted, distinct UTC-millisecond slots for exactly one resource.
 * Validates the complete configuration and both conflict snapshots before filtering.
 * Durations above MAX_BOOKING_DURATION_MINUTES fail before schedule expansion.
 * Source-anchored elapsed grids default to durationMinutes; notice is inclusive,
 * and query/window ends restrict starts only. Rejections follow DEC012 order.
 * Stored blocked bounds already contain historical buffers; current buffers apply
 * only to the candidate and need not fit availability. Callers supply complete,
 * authorized resource snapshots. No clock, environment or viewer zone is read.
 * Inherits expansion limits (62 query days/100,000 projections); candidate attempts
 * and combined busy entries default to 100,000. Budget failure throws BookingError
 * without partial results. Inputs are never mutated; returned slots own their arrays.
 * Module-level only until the public-surface story publishes the root export.
 */
export function generateSlots(
  input: GenerateSlotsInput,
  options?: GenerateSlotsOptions,
): GenerateSlotsResult {
  const { slots } = generatePreparedSlots(validateSlotInput(input, options));
  return { slots };
}

/** Internal generation seam shared with request diagnosis; retains computed state. */
export function generatePreparedSlots(prepared: PreparedSlotInput) {
  const windowEndMs = getRollingWindowEndMs({
    nowMs: prepared.nowMs,
    timeZone: prepared.schedule.timeZone,
    days: prepared.bookingType.bookingWindow.days,
  });

  const availability = prepareSlotAvailability(prepared);
  const blocked = prepareBlockedRanges(prepared.blocked);
  const externalBusy = prepareBlockedRanges(prepared.externalBusy);

  const starts = enumerateSlotStarts({
    sourceIntervals: availability.sourceIntervals,
    range: prepared.range,
    slotIntervalMs: prepared.slotIntervalMs,
    maxCandidates: prepared.limits.maxCandidates,
  });

  const slots: GenerateSlotsResult["slots"] = [];

  for (const startMs of starts) {
    const rejection = evaluateSlotCandidate({
      startMs,
      onGrid: true,
      prepared,
      windowEndMs,
      mergedIntervals: availability.mergedIntervals,
      blocked,
      externalBusy,
    });
    if (rejection !== undefined) continue;

    slots.push(createSlot(startMs, prepared));
  }

  return { slots, availability, starts, windowEndMs, blocked, externalBusy };
}

/** Materialize the same normalized, independently owned slot for either placement. */
export function createSlot(startMs: number, prepared: PreparedSlotInput): Slot {
  return {
    startsAt: fromEpochMs(startMs),
    endsAt: fromEpochMs(startMs + prepared.durationMs),
    resourceIds: [...prepared.resourceIds],
  };
}
