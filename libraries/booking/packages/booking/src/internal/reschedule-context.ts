import { assertCanRescheduleBooking, BookingError, toEpochMs } from "@makerkit/booking-core";
import type { Booking } from "@makerkit/booking-core";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { invalidCommandResult } from "./command-result.ts";
import type { OperationContext, ServiceContext } from "./context.ts";
import { resolveSlotContext } from "./slot-context.ts";
import type { SlotContext } from "./slot-context.ts";
import { validationError } from "./validation.ts";

export async function readMovableBooking<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  operation: OperationContext,
  id: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Booking> {
  const booking = await context.adapter.read.bookings.get(
    { tenantId: operation.tenantId, id },
    options,
  );
  if (booking === null) throw new BookingError("NOT_FOUND", "Booking not found");
  if (booking.id !== id || booking.tenantId !== operation.tenantId) throw invalidCommandResult();

  assertCanRescheduleBooking({ booking, now: operation.now });
  return booking;
}

export async function resolveRescheduleContext<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  booking: Booking,
  options: OperationOptions<Tx> | undefined,
  destinationBookingTypeId?: string,
): Promise<SlotContext> {
  if (booking.allocations.length === 0) {
    throw validationError("invalid_assignment_count", booking.allocations.length, ["allocations"]);
  }

  const transfer =
    destinationBookingTypeId !== undefined && destinationBookingTypeId !== booking.bookingTypeId;
  if (transfer) {
    if (context.adapter.capabilities.bookingTransfers !== true) {
      throw validationError("unsupported_booking_transfer", destinationBookingTypeId, [
        "destinationBookingTypeId",
      ]);
    }
    if (booking.seriesId !== undefined) {
      throw new BookingError("INVALID_TRANSITION", "Recurring bookings cannot change booking type");
    }
  }

  const currentContext = await resolveSlotContext(
    context,
    tenantId,
    {
      bookingTypeId: destinationBookingTypeId ?? booking.bookingTypeId,
      seats: booking.allocations[0]?.seats ?? 1,
    },
    options,
    transfer ? undefined : booking.allocations.map(({ resourceId }) => resourceId),
  );

  if (transfer && (currentContext.selectOne || currentContext.bookingType.requiresConfirmation)) {
    throw validationError("unsupported_booking_transfer", destinationBookingTypeId, [
      "destinationBookingTypeId",
    ]);
  }

  // A reschedule moves the booking; it never resizes it. The booked duration stays
  // the one the customer agreed to, even if the type's duration was edited since.
  // Every other rule (hours, grid, buffers, notice, window) is the current one.
  return {
    ...currentContext,
    bookingType: {
      ...currentContext.bookingType,
      durationMinutes: bookedDurationMinutes(booking),
    },
  };
}

/** Returns the stored booked length; only whole minutes can be validated by the engine. */
function bookedDurationMinutes(booking: Booking): number {
  const durationMinutes = (toEpochMs(booking.endsAt) - toEpochMs(booking.startsAt)) / 60_000;

  if (!Number.isInteger(durationMinutes)) {
    throw validationError("duration_mismatch", durationMinutes, ["durationMinutes"]);
  }

  return durationMinutes;
}
