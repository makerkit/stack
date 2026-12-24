import { readSchedulingOptions, schedulingIdentity } from "../../internal/scheduling-policy.ts";
import { executeBookingMutation } from "../../internal/booking-mutation.ts";
import { afterBooking, assertAfterHookScope, beforeBooking } from "../../internal/booking-hooks.ts";
import { assertCanCancelBooking, BookingError } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../../internal/idempotency.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { assertIdentifier, snapshotInput, validationError } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { BookingsNamespace } from "../../namespaces/bookings.ts";

/** Cancels eligible bookings with an atomic status, allocation and event update. */
export function createBookingCancel<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut, true>["cancel"] {
  return async (input, options) => {
    input = snapshotInput(input);
    options = options === undefined ? undefined : snapshotInput(options, ["options"]);
    const expectedVersion = options?.expectedVersion;
    const scheduling = readSchedulingOptions(context, options, "cancel");
    const operationOptions = validateOperationOptions(context, options);
    assertIdentifier(input.id, ["id"]);
    if (input.reason !== undefined && typeof input.reason !== "string") {
      throw validationError("invalid_field", input.reason, ["reason"]);
    }

    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw validationError("invalid_field", expectedVersion, ["options", "expectedVersion"]);
    }

    const operation = createOperationContext(context, tenantId);
    const request: JsonObject = {
      ...schedulingIdentity(scheduling),
      id: input.id,
      ...(input.reason === undefined ? {} : { reason: input.reason }),
    };
    const idempotency = await createIdempotency(
      operation,
      "bookings.cancel",
      input.idempotencyKey,
      request,
      expectedVersion,
    );
    const replay = await replayIdempotency(context, tenantId, idempotency, operationOptions);
    if (replay !== null) return replay as Booking<MOut>;

    try {
      assertAfterHookScope(context, "booking.cancelled", operationOptions);
      await beforeBooking(
        context,
        "booking.cancel",
        tenantId,
        {
          id: input.id,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        operationOptions,
        scheduling,
      );
      const booking = await context.adapter.read.bookings.get(
        { tenantId, id: input.id },
        operationOptions,
      );
      if (booking === null) {
        throw new BookingError("NOT_FOUND", "Booking not found");
      }

      assertCanCancelBooking({ booking, now: operation.now }, scheduling);
      if (expectedVersion !== undefined && expectedVersion !== booking.version) {
        throw new BookingError("VERSION_CONFLICT", "Booking changed concurrently");
      }

      const reason = input.reason ?? null;
      const { booking: persisted, replayed } = await executeBookingMutation(
        context,
        {
          type: "booking.setStatus",
          ...(scheduling.allowStarted ? {} : { originalStartsAt: booking.startsAt }),
          tenantId,
          bookingId: booking.id,
          expectedVersion: expectedVersion ?? booking.version,
          idempotency,
          status: "cancelled",
          blocking: false,
          cancellation: { at: operation.now, reason },
          event: {
            id: operation.generateId("evt"),
            tenantId,
            bookingId: booking.id,
            type: "cancelled",
            at: operation.now,
            payload: { v: 1, reason },
          },
        },
        operationOptions,
        booking,
      );
      if (!replayed) await afterBooking(context, "booking.cancelled", tenantId, persisted);
      return persisted as Booking<MOut>;
    } catch (error) {
      return (await recheckIdempotency(
        context,
        tenantId,
        idempotency,
        error,
        operationOptions,
      )) as Booking<MOut>;
    }
  };
}
