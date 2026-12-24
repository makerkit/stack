import {
  assertCanRescheduleBookingForStaff,
  BookingError,
  toEpochMs,
} from "@makerkit/booking-core";
import type { Booking } from "@makerkit/booking-core";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { invalidCommandResult } from "./command-result.ts";
import type { OperationContext, ServiceContext } from "./context.ts";
import { applySchedulingPolicy, type SchedulingOverrides } from "./scheduling-policy.ts";
import { resolveSlotContext } from "./slot-context.ts";
import type { SlotContext } from "./slot-context.ts";
import { validationError } from "./validation.ts";

export async function readMovableBooking<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  operation: OperationContext,
  id: string,
  options: OperationOptions<Tx> | undefined,
  scheduling: SchedulingOverrides,
): Promise<Booking> {
  const booking = await context.adapter.read.bookings.get(
    { tenantId: operation.tenantId, id },
    options,
  );
  if (booking === null) throw new BookingError("NOT_FOUND", "Booking not found");
  if (booking.id !== id || booking.tenantId !== operation.tenantId) throw invalidCommandResult();

  assertCanRescheduleBookingForStaff({ booking, now: operation.now }, scheduling);
  assertSeriesScheduling(booking, scheduling);
  return booking;
}

/** Series membership is immutable, so this restriction also applies to successful replays. */
export function assertSeriesScheduling(booking: Booking, scheduling: SchedulingOverrides): void {
  if (
    booking.seriesId !== undefined &&
    (scheduling.policy !== undefined || scheduling.placement !== undefined)
  ) {
    throw validationError("invalid_field", undefined, [
      "options",
      scheduling.policy === undefined ? "placement" : "policy",
    ]);
  }
}

export async function resolveRescheduleContext<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  booking: Booking,
  options: OperationOptions<Tx> | undefined,
  scheduling: SchedulingOverrides,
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

  // The booked length survives type edits. Transfers must also preserve it in storage.
  const durationMinutes = bookedDurationMinutes(booking);
  const requested = scheduling.policy?.durationMinutes;
  if (transfer && requested !== undefined && requested !== durationMinutes) {
    throw validationError("duration_mismatch", requested, ["options", "policy", "durationMinutes"]);
  }
  return applySchedulingPolicy(
    {
      ...currentContext,
      bookingType: { ...currentContext.bookingType, durationMinutes },
    },
    scheduling,
  );
}

/** Returns the stored booked length; only whole minutes can be validated by the engine. */
function bookedDurationMinutes(booking: Booking): number {
  const durationMinutes = (toEpochMs(booking.endsAt) - toEpochMs(booking.startsAt)) / 60_000;

  if (!Number.isInteger(durationMinutes)) {
    throw validationError("duration_mismatch", durationMinutes, ["durationMinutes"]);
  }

  return durationMinutes;
}
