import { BookingError } from "../errors.ts";
import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import { isBookingStatus } from "../lifecycle.ts";
import { toEpochMs } from "../time/instant.ts";
import { describeInput } from "../time/validation.ts";
import type { BookingGuardInput } from "./guard-contracts.ts";

const invalid = createInvalidInputError("Invalid booking rescheduling input");

/**
 * Validates structure and instants, then permits only confirmed bookings before their start.
 * Rescheduling is an operation, not a same-status lifecycle transition. Status failure
 * precedes the cutoff: INVALID_TRANSITION carries invalid_reschedule_status or booking_started.
 * There is no started-booking override. Malformed structure uses invalid_booking_guard;
 * unknown statuses use invalid_booking_status. Instant parser reasons propagate and all
 * error details are bounded. Does not authorize, mutate, or validate destination availability;
 * callers validate the destination separately with validateBookingRequest.
 */
export function assertCanRescheduleBooking(input: BookingGuardInput): { allowed: true } {
  if (!isRecord(input) || !isRecord(input.booking)) {
    throw invalid("invalid_booking_guard", input);
  }

  const { booking } = input;
  if (!isBookingStatus(booking.status)) {
    throw invalid("invalid_booking_status", booking.status);
  }
  const startsAtMs = toEpochMs(booking.startsAt);
  const nowMs = toEpochMs(input.now);

  if (booking.status !== "confirmed") {
    throw new BookingError("INVALID_TRANSITION", "Only confirmed bookings can be rescheduled", {
      details: { reason: "invalid_reschedule_status", value: describeInput(booking.status) },
    });
  }
  if (nowMs >= startsAtMs) {
    throw new BookingError("INVALID_TRANSITION", "Started booking cannot be rescheduled", {
      details: { reason: "booking_started", value: describeInput(booking.startsAt) },
    });
  }
  return { allowed: true };
}
