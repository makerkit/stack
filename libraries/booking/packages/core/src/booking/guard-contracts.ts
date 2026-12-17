import type { Booking } from "../types/entities.ts";
import type { InstantInput } from "../types/time.ts";

/** Current booking state and explicit clock instant for deterministic lifecycle guards. */
export interface BookingGuardInput {
  booking: Pick<Booking, "status" | "startsAt">;
  now: InstantInput;
}
