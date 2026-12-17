import type { Booking } from "@makerkit/booking-core";
import type { BookingAdapter } from "../adapter.ts";
import { isBlockingStatus, parseInstant } from "@makerkit/booking-core";
import { invalidCommandResult } from "./command-result.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { ServiceContext } from "./context.ts";
import { validationError } from "./validation.ts";

export function assertHoldsSupported<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
): NonNullable<BookingAdapter<Tx>["read"]["bookings"]["listDueHolds"]> {
  const { adapter } = context;
  const { bookings } = adapter.read;
  if (adapter.capabilities.holds !== true || typeof bookings.listDueHolds !== "function") {
    throw validationError("unsupported_holds", adapter.id);
  }
  return bookings.listDueHolds.bind(bookings);
}

/**
 * Whether a booking occupies its allocations and counts toward booking limits at `nowMs`.
 * A timed hold does so only before its deadline: it can no longer be confirmed after it,
 * so its slot is free even if the expiry sweep has not recorded the expiry yet.
 */
export function reservesCapacity(
  booking: Pick<Booking, "status" | "holdExpiresAt">,
  nowMs: number,
): boolean {
  if (!isBlockingStatus(booking.status)) return false;
  if (booking.status !== "held" || booking.holdExpiresAt === undefined) return true;

  return nowMs < Date.parse(booking.holdExpiresAt);
}

export function assertTimedBooking(booking: Booking, tenantId: string, id = booking.id): void {
  if (booking.tenantId !== tenantId || booking.id !== id || booking.holdExpiresAt === undefined) {
    throw invalidCommandResult();
  }

  try {
    parseInstant(booking.holdExpiresAt);
  } catch {
    throw invalidCommandResult();
  }
}

export function validateHoldTtl(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1440) {
    throw validationError("out_of_range", value, ["ttlMinutes"]);
  }
  return value;
}
