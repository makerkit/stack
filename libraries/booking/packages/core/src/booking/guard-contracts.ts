import { isRecord, type createInvalidInputError } from "../internal/guards.ts";
import type { Booking } from "../types/entities.ts";
import type { InstantInput } from "../types/time.ts";

/** Current booking state and explicit clock instant for deterministic lifecycle guards. */
export interface BookingGuardInput {
  booking: Pick<Booking, "status" | "startsAt">;
  now: InstantInput;
}

/** Read the trusted cutoff override only from guard options, never booking data. */
export function readAllowStarted(
  options: { allowStarted?: boolean } | undefined,
  invalid: ReturnType<typeof createInvalidInputError>,
): boolean {
  if (options !== undefined && !isRecord(options)) {
    throw invalid("invalid_booking_guard", options);
  }

  const allowStarted = options?.allowStarted;
  if (allowStarted !== undefined && typeof allowStarted !== "boolean") {
    throw invalid("invalid_booking_guard", allowStarted);
  }

  return allowStarted === true;
}
