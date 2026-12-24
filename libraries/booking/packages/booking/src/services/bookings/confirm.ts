import { readSchedulingOptions } from "../../internal/scheduling-policy.ts";
import { executeBookingMutation } from "../../internal/booking-mutation.ts";
import { afterBooking, assertAfterHookScope, beforeBooking } from "../../internal/booking-hooks.ts";
import { BookingError } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import { invalidCommandResult } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { assertHoldsSupported, assertTimedBooking } from "../../internal/holds.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../../internal/idempotency.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { assertIdentifier, snapshotInput, validationError } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { BookingsNamespace } from "../../namespaces/bookings.ts";

export function createBookingConfirm<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut>["confirm"] {
  return async (input, options) => {
    input = snapshotInput(input);
    readSchedulingOptions(context, options, "confirm");
    options = options === undefined ? undefined : snapshotInput(options, ["options"]);
    const expectedVersion = options?.expectedVersion;
    const operationOptions = validateOperationOptions(context, options);
    assertHoldsSupported(context);
    assertIdentifier(input.id, ["id"]);
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw validationError("invalid_field", expectedVersion, ["options", "expectedVersion"]);
    }

    const operation = createOperationContext(context, tenantId);
    const idempotency = await createIdempotency(
      operation,
      "bookings.confirm",
      input.idempotencyKey,
      { id: input.id },
      expectedVersion,
    );
    const replay = await replayIdempotency(context, tenantId, idempotency, operationOptions);
    if (replay !== null) {
      assertTimedBooking(replay, tenantId, input.id);
      return replay as Booking<MOut>;
    }

    try {
      assertAfterHookScope(context, "booking.confirmed", operationOptions);
      await beforeBooking(
        context,
        "booking.confirm",
        tenantId,
        {
          id: input.id,
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        operationOptions,
      );
      const booking = await context.adapter.read.bookings.get(
        { tenantId, id: input.id },
        operationOptions,
      );
      if (booking === null) throw new BookingError("NOT_FOUND", "Booking not found");
      if (booking.id !== input.id || booking.tenantId !== tenantId) throw invalidCommandResult();

      const { booking: persisted, replayed } = await executeBookingMutation(
        context,
        {
          type: "booking.setStatus",
          holdAction: "confirm",
          tenantId,
          bookingId: booking.id,
          expectedVersion: expectedVersion ?? booking.version,
          idempotency,
          status: "confirmed",
          blocking: true,
          cancellation: null,
          event: {
            id: operation.generateId("evt"),
            tenantId,
            bookingId: booking.id,
            type: "confirmed",
            at: operation.now,
            payload: { v: 1 },
          },
        },
        operationOptions,
        booking,
      );
      assertTimedBooking(persisted, tenantId, input.id);
      if (!replayed) await afterBooking(context, "booking.confirmed", tenantId, persisted);
      return persisted as Booking<MOut>;
    } catch (error) {
      const replayed = await recheckIdempotency(
        context,
        tenantId,
        idempotency,
        error,
        operationOptions,
      );
      assertTimedBooking(replayed, tenantId, input.id);
      return replayed as Booking<MOut>;
    }
  };
}
