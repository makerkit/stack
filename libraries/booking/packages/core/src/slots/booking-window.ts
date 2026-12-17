import { Temporal } from "../internal/temporal.ts";
import { fromEpochMs } from "../time/instant.ts";
import { timeValidationError } from "../time/validation.ts";

/** Maximum rolling booking-window days accepted when writing a booking type (DEC013). */
export const MAX_BOOKING_WINDOW_DAYS = 3_660;

const LAST_SUPPORTED_MS = 253402300799999;

/**
 * Computes the exclusive rolling-window boundary from validated slot configuration.
 * Includes today and the following `days` calendar dates in the schedule's explicit
 * zone. Uses the target date's actual start of day, including missing midnight or
 * skipped dates, rather than adding elapsed 24-hour periods. Internal seam only.
 * Clamps the end to the last supported instant (DEC013) so existing booking types
 * remain readable as the clock approaches the supported year limit.
 * Unsupported input instants and local years below 0001 still fail validation.
 */
export function getRollingWindowEndMs(input: {
  nowMs: number;
  timeZone: string;
  days: number;
}): number {
  // fromEpochMs is called only to assert that the instant is within supported UTC years.
  fromEpochMs(input.nowMs);

  const today = Temporal.Instant.fromEpochMilliseconds(input.nowMs)
    .toZonedDateTimeISO(input.timeZone)
    .toPlainDate();
  if (today.year < 1) {
    throw timeValidationError("out_of_range", today.toString(), "Unsupported schedule-local year");
  }

  if (today.year > 9999) return LAST_SUPPORTED_MS;

  let endDate: Temporal.PlainDate;
  try {
    endDate = today.add({ days: input.days + 1 });
  } catch {
    return LAST_SUPPORTED_MS;
  }
  if (endDate.year > 9999) {
    return LAST_SUPPORTED_MS;
  }

  const endMs = endDate.toZonedDateTime(input.timeZone).epochMilliseconds;
  fromEpochMs(endMs);

  return endMs;
}

/**
 * Checks only a validated candidate start against a prepared exclusive boundary.
 * Returns rejection data, or undefined when the window permits the start.
 * Booking ends may extend past the boundary; notice and containment are separate
 * predicates. Reads no clock and does not alter the candidate's source grid.
 */
export function checkBookingWindow(input: { startMs: number; windowEndMs: number }):
  | {
      valid: false;
      code: "OUTSIDE_BOOKING_WINDOW";
      details: { reason: "outside_booking_window"; value: string };
    }
  | undefined {
  if (input.startMs >= input.windowEndMs) {
    return {
      valid: false,
      code: "OUTSIDE_BOOKING_WINDOW",
      details: { reason: "outside_booking_window", value: fromEpochMs(input.startMs) },
    };
  }
  return undefined;
}
