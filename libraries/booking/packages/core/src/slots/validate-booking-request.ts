import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import { fromEpochMs, toEpochMs } from "../time/instant.ts";
import type { Slot } from "../types/entities.ts";
import type { InstantInput } from "../types/time.ts";
import type { GenerateSlotsOptions, SlotContextInput } from "./contracts.ts";
import { assertDurationWithinCap } from "./duration.ts";
import { evaluateManualCandidate, evaluateSlotCandidate } from "./evaluate-candidate.ts";
import { createSlot, generatePreparedSlots } from "./generate-slots.ts";
import { validateSlotInput } from "./validate-input.ts";
import type { PreparedSlotInput } from "./validate-input.ts";

/** Authorized rule/snapshot context and requested start; duration cannot override the rules. */
export interface ValidateBookingRequestInput extends SlotContextInput {
  startsAt: InstantInput;
  durationMinutes?: number;
}

/** Expected unavailable-start codes. GROWABLE in minor releases. */
export type SlotRejectionCode =
  | "OUTSIDE_AVAILABILITY"
  | "MIN_NOTICE_VIOLATION"
  | "OUTSIDE_BOOKING_WINDOW"
  | "SLOT_UNAVAILABLE";

/** Deterministic business-rejection reasons. GROWABLE in minor releases. */
export type SlotRejectionReason =
  | "min_notice"
  | "outside_booking_window"
  | "off_grid"
  | "outside_availability"
  | "blocked_range_overlap"
  | "external_busy_overlap";

/** Accepted slot, or expected rejection with its normalized requested start. */
export type ValidateBookingRequestResult =
  | { valid: true; slot: Slot }
  | {
      valid: false;
      code: SlotRejectionCode;
      details: { reason: SlotRejectionReason; value: string };
    };

const invalid = createInvalidInputError("Invalid booking request");

/** An explicit duration may only restate the configured one; it never overrides it. */
function assertConfiguredDuration(duration: unknown, configuredMinutes: number): void {
  if (typeof duration !== "number" || !Number.isSafeInteger(duration) || duration <= 0) {
    throw invalid("invalid_booking_rule", duration);
  }

  assertDurationWithinCap(duration);

  if (duration !== configuredMinutes) {
    throw invalid("duration_mismatch", duration);
  }
}

/**
 * Accepts exclusively through generateSlots over [startsAt, startsAt + 1ms).
 * Diagnoses rejection with the same source grids and predicates, in order: notice,
 * window, grid, containment, stored conflict, external busy. Detail values are UTC
 * millisecond starts. Malformed inputs/configuration, duration mismatch and exhausted
 * generation budgets throw BookingError; expected unavailability returns data.
 * Durations are capped at 366 elapsed days. An explicit duration must be a positive
 * safe integer equal to the configured one.
 * Inherits generation limits/defaults and single-resource cardinality. Callers provide
 * complete stored blocked snapshots (including historical buffers); for rescheduling,
 * omit the original allocation. No reservation, mutation or clock read occurs.
 */
export function validateBookingRequest(
  input: ValidateBookingRequestInput,
  options?: GenerateSlotsOptions,
): ValidateBookingRequestResult {
  // Existing callers can forward extra properties alongside generation limits.
  return validateRequest(input, options, "scheduled");
}

/**
 * Trusted servers may specify manual placement to skip notice, booking window,
 * grid and hours. Ended visits (now >= endsAt) fail with MIN_NOTICE_VIOLATION
 * unless allowEnded is true. Both conflict snapshots and buffers still apply.
 * Never accept these options from end-user input.
 */
export function validateBookingRequestForStaff(
  input: ValidateBookingRequestInput,
  options?: GenerateSlotsOptions &
    (
      | { placement?: "scheduled"; allowEnded?: never }
      | { placement: "manual"; allowEnded?: boolean }
    ),
): ValidateBookingRequestResult {
  const placement = options?.placement;
  const allowEnded = options?.allowEnded;
  if (allowEnded !== undefined && (placement !== "manual" || typeof allowEnded !== "boolean")) {
    throw invalid("invalid_slot_input", allowEnded);
  }
  return validateRequest(input, options, placement, allowEnded);
}

function validateRequest(
  input: ValidateBookingRequestInput,
  options: GenerateSlotsOptions | undefined,
  placement: "scheduled" | "manual" | undefined,
  allowEnded = false,
): ValidateBookingRequestResult {
  if (!isRecord(input)) {
    throw invalid("invalid_slot_input", input);
  }

  const startMs = toEpochMs(input.startsAt);
  const generationInput = {
    ...input,
    range: { from: fromEpochMs(startMs), to: fromEpochMs(startMs + 1) },
  };

  // Validate the entire context before considering any business rejection.
  const prepared = validateSlotInput(generationInput, options);
  const duration = input.durationMinutes;

  if (duration !== undefined) {
    assertConfiguredDuration(duration, prepared.bookingType.durationMinutes);
  }

  if (placement === "manual") {
    const rejection = evaluateManualCandidate(startMs, prepared, allowEnded);
    return rejection ?? { valid: true, slot: createSlot(startMs, prepared) };
  }
  if (placement !== undefined && placement !== "scheduled") {
    throw invalid("invalid_slot_input", placement);
  }

  const generated = generatePreparedSlots(prepared);
  const slot = generated.slots[0];

  if (slot !== undefined) {
    return { valid: true, slot };
  }

  return diagnoseRejection(startMs, prepared, generated);
}

/**
 * Runs the shared predicates using generation state for a rejected start.
 * Empty generation guarantees one rejects in the same DEC012 order.
 */
function diagnoseRejection(
  startMs: number,
  prepared: PreparedSlotInput,
  generated: ReturnType<typeof generatePreparedSlots>,
): ValidateBookingRequestResult {
  const { availability, starts, windowEndMs, blocked, externalBusy } = generated;

  return evaluateSlotCandidate({
    startMs,
    onGrid: starts.includes(startMs),
    prepared,
    windowEndMs,
    mergedIntervals: availability.mergedIntervals,
    blocked,
    externalBusy,
  })!;
}
