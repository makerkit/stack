import { fromEpochMs } from "../time/instant.ts";
import type { IntervalMs } from "../types/time.ts";
import { isBookedRangeAvailable } from "./availability.ts";
import { findBlockedConflict, prepareBlockedRanges } from "./blocked.ts";
import { checkBookingWindow } from "./booking-window.ts";
import { findExternalBusyConflict } from "./external-busy.ts";
import { checkMinimumNotice } from "./notice.ts";
import type { PreparedSlotInput } from "./validate-input.ts";

/** Validated per-call state; conflict arrays are normalized once before evaluation. */
export interface SlotCandidateEvaluationInput {
  startMs: number;
  onGrid: boolean;
  prepared: PreparedSlotInput;
  windowEndMs: number;
  mergedIntervals: readonly IntervalMs[];
  blocked: readonly IntervalMs[];
  externalBusy: readonly IntervalMs[];
}

/** Expected business rejection; malformed public configuration is validated separately. */
export type SlotCandidateRejection = {
  valid: false;
  code:
    | "MIN_NOTICE_VIOLATION"
    | "OUTSIDE_BOOKING_WINDOW"
    | "OUTSIDE_AVAILABILITY"
    | "SLOT_UNAVAILABLE";
  details: {
    reason:
      | "min_notice"
      | "outside_booking_window"
      | "off_grid"
      | "outside_availability"
      | "blocked_range_overlap"
      | "external_busy_overlap";
    value: string;
  };
};

function rejectCandidate(
  startMs: number,
  code: SlotCandidateRejection["code"],
  reason: SlotCandidateRejection["details"]["reason"],
): SlotCandidateRejection {
  return {
    valid: false,
    code,
    details: { reason, value: fromEpochMs(startMs) },
  };
}

/**
 * Evaluates validated candidate state in DEC012 order: notice, window, grid,
 * booked containment, stored conflict, external conflict. Returns undefined on
 * acceptance. Conflict bounds already include stored historical buffers; only
 * the candidate receives current buffers, which may extend outside availability.
 * Uses indexed containment/conflict lookups, reads no clock and mutates no input.
 * Internal seam shared by listing and request diagnostics, absent from root exports.
 */
export function evaluateSlotCandidate(
  input: SlotCandidateEvaluationInput,
): SlotCandidateRejection | undefined {
  const { startMs, prepared } = input;

  const notice = checkMinimumNotice({
    startMs,
    nowMs: prepared.nowMs,
    minNoticeMs: prepared.minNoticeMs,
  });

  if (notice !== undefined) {
    return notice;
  }

  const window = checkBookingWindow({ startMs, windowEndMs: input.windowEndMs });

  if (window !== undefined) {
    return window;
  }

  if (!input.onGrid) return rejectCandidate(startMs, "OUTSIDE_AVAILABILITY", "off_grid");

  const bookedRange = { startMs, endMs: startMs + prepared.durationMs };

  if (!isBookedRangeAvailable({ bookedRange, mergedIntervals: input.mergedIntervals })) {
    return rejectCandidate(startMs, "OUTSIDE_AVAILABILITY", "outside_availability");
  }

  return evaluateConflicts(input);
}

/** Only explicit permission to record past visits removes the exclusive end cutoff. */
export function evaluateManualCandidate(
  startMs: number,
  prepared: PreparedSlotInput,
  allowEnded: boolean,
): SlotCandidateRejection | undefined {
  if (!allowEnded && prepared.nowMs >= startMs + prepared.durationMs) {
    return rejectCandidate(startMs, "MIN_NOTICE_VIOLATION", "min_notice");
  }

  return evaluateConflicts({
    startMs,
    prepared,
    blocked: prepareBlockedRanges(prepared.blocked),
    externalBusy: prepareBlockedRanges(prepared.externalBusy),
  });
}

function evaluateConflicts(
  input: Pick<SlotCandidateEvaluationInput, "startMs" | "prepared" | "blocked" | "externalBusy">,
): SlotCandidateRejection | undefined {
  const { startMs, prepared } = input;

  // Only the candidate gets the current buffers; stored bounds already carry theirs.
  const bufferedRange = {
    startMs: startMs - prepared.bufferBeforeMs,
    endMs: startMs + prepared.durationMs + prepared.bufferAfterMs,
  };

  if (findBlockedConflict(bufferedRange, input.blocked) !== undefined) {
    return rejectCandidate(startMs, "SLOT_UNAVAILABLE", "blocked_range_overlap");
  }

  if (findExternalBusyConflict(bufferedRange, input.externalBusy) !== undefined) {
    return rejectCandidate(startMs, "SLOT_UNAVAILABLE", "external_busy_overlap");
  }

  return undefined;
}
