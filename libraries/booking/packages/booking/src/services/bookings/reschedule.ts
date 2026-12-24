import { readSchedulingOptions, schedulingIdentity } from "../../internal/scheduling-policy.ts";
import { executeBookingMutation } from "../../internal/booking-mutation.ts";
import { afterBooking, assertAfterHookScope, beforeBooking } from "../../internal/booking-hooks.ts";
import { bookingLimitReached, commandLimitPeriods } from "../../internal/booking-limits.ts";
import { bookingLimitError } from "../../internal/command-result.ts";
import { BookingError, fromEpochMs, parseInstant, toEpochMs } from "@makerkit/booking-core";
import type { Booking, JsonObject, Slot } from "@makerkit/booking-core";
import type { BookingCommand } from "../../adapter.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { OperationContext, ServiceContext } from "../../internal/context.ts";
import { writeUnderCurrentConfiguration } from "../../internal/current-configuration.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../../internal/idempotency.ts";
import {
  assertSeriesScheduling,
  readMovableBooking,
  resolveRescheduleContext,
} from "../../internal/reschedule-context.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import {
  bookingAdmission,
  readSlotBlockedRanges,
  validateSlotRequest,
} from "../../internal/slot-context.ts";
import type { SlotContext } from "../../internal/slot-context.ts";
import {
  assertIdentifier,
  parseField,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { BookingsNamespace } from "../../namespaces/bookings.ts";
import type { OperationOptions } from "../../options.ts";

/** Creates stable-ID rescheduling that applies the destination policy and replays before eligibility checks. */
export function createBookingReschedule<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut, true>["reschedule"] {
  return async (input, options) => {
    input = snapshotInput(input);
    const mutationOptions = options === undefined ? undefined : snapshotInput(options, ["options"]);
    const scheduling = readSchedulingOptions(context, mutationOptions, "reschedule");
    const operationOptions = validateOperationOptions(context, mutationOptions);
    const expectedVersion = mutationOptions?.expectedVersion;
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw validationError("invalid_field", expectedVersion, ["options", "expectedVersion"]);
    }

    assertIdentifier(input.id, ["id"]);
    const { destinationBookingTypeId } = input;
    const destination: JsonObject =
      destinationBookingTypeId === undefined ? {} : { destinationBookingTypeId };
    if (destinationBookingTypeId !== undefined) {
      assertIdentifier(destinationBookingTypeId, ["destinationBookingTypeId"]);
    }
    const startsAt = parseField(input.startsAt, ["startsAt"], parseInstant);
    const operation = createOperationContext(context, tenantId);
    const idempotency = await createIdempotency(
      operation,
      "bookings.reschedule",
      input.idempotencyKey,
      { id: input.id, startsAt, ...destination, ...schedulingIdentity(scheduling) },
      expectedVersion,
    );
    const replay = await replayIdempotency(context, tenantId, idempotency, operationOptions);
    if (replay !== null) {
      assertSeriesScheduling(replay, scheduling);
      return replay as Booking<MOut>;
    }

    try {
      assertAfterHookScope(context, "booking.rescheduled", operationOptions);
      await beforeBooking(
        context,
        "booking.reschedule",
        tenantId,
        {
          id: input.id,
          startsAt,
          ...destination,
          ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        },
        operationOptions,
        scheduling,
      );
      const booking = await readMovableBooking(
        context,
        operation,
        input.id,
        operationOptions,
        scheduling,
      );
      if (expectedVersion !== undefined && expectedVersion !== booking.version) {
        throw new BookingError("VERSION_CONFLICT", "Booking changed concurrently");
      }

      const { booking: persisted, replayed } = await writeUnderCurrentConfiguration(
        startsAt,
        () =>
          resolveRescheduleContext(
            context,
            tenantId,
            booking,
            operationOptions,
            scheduling,
            destinationBookingTypeId,
          ),
        async (slotContext) => {
          const slot = await validateDestination(
            context,
            operation,
            booking,
            slotContext,
            startsAt,
            operationOptions,
          );
          const command = buildRescheduleCommand(
            operation,
            booking,
            slotContext,
            slot,
            scheduling.allowStarted,
          );
          command.expectedVersion = expectedVersion ?? booking.version;
          command.idempotency = idempotency;

          return executeBookingMutation(context, command, operationOptions, booking);
        },
      );

      if (!replayed) await afterBooking(context, "booking.rescheduled", tenantId, persisted);
      return persisted as Booking<MOut>;
    } catch (error) {
      const winner = await recheckIdempotency(
        context,
        tenantId,
        idempotency,
        error,
        operationOptions,
      );
      assertSeriesScheduling(winner, scheduling);
      return winner as Booking<MOut>;
    }
  };
}

async function validateDestination<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  operation: OperationContext,
  booking: Booking,
  slotContext: SlotContext,
  startsAt: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Slot> {
  const blocked = await readSlotBlockedRanges(
    context,
    operation.tenantId,
    slotContext,
    { startsAt, excludeBookingId: booking.id },
    options,
  );
  const result = validateSlotRequest(
    slotContext,
    blocked,
    startsAt,
    operation.now,
    context.maxRangeDays,
  );
  if (!result.valid) {
    throw new BookingError(result.code, "Requested slot is unavailable", {
      details: result.details,
    });
  }

  if (
    await bookingLimitReached(
      context,
      operation.tenantId,
      slotContext.bookingType,
      result.slot,
      options,
      booking.id,
    )
  ) {
    throw bookingLimitError(startsAt);
  }

  return result.slot;
}

function buildRescheduleCommand(
  operation: OperationContext,
  booking: Booking,
  context: SlotContext,
  { startsAt, endsAt, resourceIds }: Slot,
  allowStarted = false,
): Extract<BookingCommand, { type: "booking.reschedule" }> {
  const { bookingType, seats } = context;
  const transfer =
    bookingType.id !== booking.bookingTypeId
      ? { bookingTypeId: bookingType.id, expectedVersion: bookingType.version }
      : undefined;
  return {
    type: "booking.reschedule",
    admission: bookingAdmission(context, resourceIds, startsAt),
    ...commandLimitPeriods(bookingType, { startsAt, endsAt }),
    ...(allowStarted ? {} : { originalStartsAt: booking.startsAt }),
    ...(transfer === undefined ? {} : { transfer }),
    tenantId: operation.tenantId,
    bookingId: booking.id,
    expectedVersion: booking.version,
    idempotency: null,
    startsAt,
    endsAt,
    allocations: resourceIds.map((resourceId) => ({
      resourceId,
      ...(seats === 1 ? {} : { seats }),
      startsAt,
      endsAt,
      blockedStartsAt: fromEpochMs(toEpochMs(startsAt) - bookingType.bufferBeforeMinutes * 60_000),
      blockedEndsAt: fromEpochMs(toEpochMs(endsAt) + bookingType.bufferAfterMinutes * 60_000),
    })),
    event: {
      id: operation.generateId("evt"),
      tenantId: operation.tenantId,
      bookingId: booking.id,
      type: "rescheduled",
      at: operation.now,
      payload: {
        v: 1,
        from: {
          startsAt: booking.startsAt,
          endsAt: booking.endsAt,
          ...(transfer === undefined
            ? {}
            : {
                bookingTypeId: booking.bookingTypeId,
                resourceIds: booking.allocations.map(({ resourceId }) => resourceId),
              }),
        },
        to: {
          startsAt,
          endsAt,
          ...(transfer === undefined ? {} : { bookingTypeId: bookingType.id }),
        },
      },
    },
  };
}
