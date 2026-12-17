import { timeValidationError } from "../time/validation.ts";

/** Maximum booking duration: 366 elapsed days (ADR-0021). */
export const MAX_BOOKING_DURATION_MINUTES = 527_040;

/** Rejects excessive durations before schedule expansion can consume work. */
export function assertDurationWithinCap(durationMinutes: number): void {
  if (durationMinutes > MAX_BOOKING_DURATION_MINUTES) {
    throw timeValidationError("out_of_range", durationMinutes, "Booking duration exceeds 366 days");
  }
}
