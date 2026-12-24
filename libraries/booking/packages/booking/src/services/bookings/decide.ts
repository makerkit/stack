import { readSchedulingOptions } from "../../internal/scheduling-policy.ts";
import { executeBookingMutation } from "../../internal/booking-mutation.ts";
import { BookingError } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import type { RejectBookingInput } from "../../namespaces/bookings.ts";
import type { MutationOptions } from "../../options.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import { assertApprovalsSupported } from "../../internal/approvals.ts";
import { afterBooking, assertAfterHookScope, beforeBooking } from "../../internal/booking-hooks.ts";
import { invalidCommandResult } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import {
  createIdempotency,
  recheckIdempotency,
  replayIdempotency,
} from "../../internal/idempotency.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { assertIdentifier, snapshotInput, validationError } from "../../internal/validation.ts";

function verifyManagedBooking(booking: Booking | null, tenantId: string, id: string): Booking {
  if (booking?.id !== id || booking.tenantId !== tenantId || booking.approvalRequired !== true) {
    throw invalidCommandResult();
  }
  return booking;
}

export function createBookingDecision<Tx, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  action: "approve" | "reject",
) {
  const approve = action === "approve";
  const event = approve ? "approved" : "rejected";
  return async (
    input: RejectBookingInput,
    options?: MutationOptions<Tx>,
  ): Promise<Booking<MOut>> => {
    input = snapshotInput(input);
    readSchedulingOptions(context, options, action);
    options = options === undefined ? undefined : snapshotInput(options, ["options"]);
    const { id, idempotencyKey } = input;
    const expectedVersion = options?.expectedVersion;
    const operationOptions = validateOperationOptions(context, options);
    assertApprovalsSupported(context);
    assertIdentifier(id, ["id"]);
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw validationError("invalid_field", expectedVersion, ["options", "expectedVersion"]);
    }
    const reason = approve ? undefined : input.reason;
    if (reason !== undefined && typeof reason !== "string") {
      throw validationError("invalid_field", reason, ["reason"]);
    }
    const request = { id, ...(reason === undefined ? {} : { reason }) };
    const operation = createOperationContext(context, tenantId);
    const idempotency = await createIdempotency(
      operation,
      `bookings.${action}`,
      idempotencyKey,
      request,
      expectedVersion,
    );
    const replay = await replayIdempotency(context, tenantId, idempotency, operationOptions);
    if (replay !== null) return verifyManagedBooking(replay, tenantId, id) as Booking<MOut>;

    try {
      assertAfterHookScope(context, `booking.${event}`, operationOptions);
      await beforeBooking(
        context,
        `booking.${action}`,
        tenantId,
        { ...request, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) },
        operationOptions,
      );

      const booking = await context.adapter.read.bookings.get({ tenantId, id }, operationOptions);
      if (booking === null) throw new BookingError("NOT_FOUND", "Booking not found");
      if (booking.id !== id || booking.tenantId !== tenantId) throw invalidCommandResult();
      const { booking: persisted, replayed } = await executeBookingMutation(
        context,
        {
          type: "booking.setStatus",
          approvalAction: action,
          tenantId,
          bookingId: id,
          expectedVersion: expectedVersion ?? booking.version,
          idempotency,
          status: approve ? "confirmed" : "rejected",
          blocking: approve,
          cancellation: null,
          event: {
            id: operation.generateId("evt"),
            tenantId,
            bookingId: id,
            type: event,
            at: operation.now,
            payload: approve ? { v: 1 } : { v: 1, reason: reason ?? null },
          },
        },
        operationOptions,
        booking,
      );
      verifyManagedBooking(persisted, tenantId, id);
      if (!replayed) await afterBooking(context, `booking.${event}`, tenantId, persisted);
      return persisted as Booking<MOut>;
    } catch (error) {
      const replayed = await recheckIdempotency(
        context,
        tenantId,
        idempotency,
        error,
        operationOptions,
      );
      return verifyManagedBooking(replayed, tenantId, id) as Booking<MOut>;
    }
  };
}
