/** The six lowercase lifecycle statuses; adding a status requires a major version. */
export const BOOKING_STATUSES = [
  "held",
  "pending",
  "confirmed",
  "cancelled",
  "rejected",
  "expired",
] as const;

/** The only closed union; a new status requires a major version. */
export type BookingStatus = (typeof BOOKING_STATUSES)[number];

const transitions = {
  held: ["confirmed", "expired", "cancelled"],
  pending: ["confirmed", "rejected", "cancelled"],
  confirmed: ["cancelled"],
  cancelled: [],
  rejected: [],
  expired: [],
} as const satisfies Record<BookingStatus, readonly BookingStatus[]>;

/** Narrows an unknown value to one of the six lowercase statuses in the closed set. */
export function isBookingStatus(value: unknown): value is BookingStatus {
  return typeof value === "string" && (BOOKING_STATUSES as readonly string[]).includes(value);
}

/** Returns whether a closed-set status blocks time; unknown JavaScript inputs return false. */
export function isBlockingStatus(status: BookingStatus): boolean {
  return (
    isBookingStatus(status) && (status === "held" || status === "pending" || status === "confirmed")
  );
}

/** Checks the lifecycle table; same-status and unknown JavaScript inputs return false. */
export function canTransition(from: BookingStatus, to: BookingStatus): boolean {
  if (!isBookingStatus(from) || !isBookingStatus(to)) {
    return false;
  }

  const allowed: readonly BookingStatus[] = transitions[from];
  return allowed.includes(to);
}
