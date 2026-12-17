import { BookingError } from "../errors.ts";
import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import { canTransition, isBookingStatus } from "../lifecycle.ts";
import { toEpochMs } from "../time/instant.ts";
import { describeInput } from "../time/validation.ts";
import type { BookingGuardInput } from "./guard-contracts.ts";

/** Trusted server-side cancellation policy; never populate from untrusted end-user input. */
export interface CancelBookingGuardOptions {
  /** Allow cancellation at or after start; status eligibility still applies. Defaults to false. */
  allowStarted?: boolean;
}

const invalid = createInvalidInputError("Invalid booking cancellation input");

/**
 * Validates structure and instants, then requires the existing transition to cancelled.
 * Rejects now >= startsAt unless the trusted allowStarted option is true. Status failure
 * precedes the cutoff: INVALID_TRANSITION carries invalid_status_transition or booking_started.
 * Malformed structure/options use invalid_booking_guard; unknown statuses use
 * invalid_booking_status. Instant parser reasons propagate. All error details are bounded.
 * Does not authorize the caller or mutate the booking.
 */
export function assertCanCancelBooking(
  input: BookingGuardInput,
  options?: CancelBookingGuardOptions,
): { allowed: true } {
  if (options !== undefined && !isRecord(options)) {
    throw invalid("invalid_booking_guard", options);
  }

  if (options?.allowStarted !== undefined && typeof options.allowStarted !== "boolean") {
    throw invalid("invalid_booking_guard", options.allowStarted);
  }

  if (!isRecord(input) || !isRecord(input.booking)) {
    throw invalid("invalid_booking_guard", input);
  }

  const { booking } = input;

  if (!isBookingStatus(booking.status)) {
    throw invalid("invalid_booking_status", booking.status);
  }

  const startsAtMs = toEpochMs(booking.startsAt);
  const nowMs = toEpochMs(input.now);

  if (!canTransition(booking.status, "cancelled")) {
    throw new BookingError("INVALID_TRANSITION", "Booking cannot transition to cancelled", {
      details: { reason: "invalid_status_transition", value: describeInput(booking.status) },
    });
  }

  if (options?.allowStarted !== true && nowMs >= startsAtMs) {
    throw new BookingError("INVALID_TRANSITION", "Started booking cannot be cancelled", {
      details: { reason: "booking_started", value: describeInput(booking.startsAt) },
    });
  }

  return { allowed: true };
}
