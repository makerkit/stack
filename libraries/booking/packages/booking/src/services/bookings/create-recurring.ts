import { readSchedulingOptions } from "../../internal/scheduling-policy.ts";
import { afterBooking } from "../../internal/booking-hooks.ts";
import { BookingError, expandRecurrence, parseTimeZone, toEpochMs } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import { invalidCommandResult } from "../../internal/command-result.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { writeUnderCurrentConfiguration } from "../../internal/current-configuration.ts";
import {
  createIdempotency,
  replayIdempotency,
  recheckIdempotency,
} from "../../internal/idempotency.ts";
import { transformBookingMetadata } from "../../internal/metadata.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { resolveSlotContext } from "../../internal/slot-context.ts";
import type { SlotContext } from "../../internal/slot-context.ts";
import { parseField, snapshotInput, validationError } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { BookingsNamespace } from "../../namespaces/bookings.ts";
import type { OperationOptions } from "../../options.ts";
import {
  executeBookingCreate,
  prepareBookingCreate,
  prepareReservationMetadata,
} from "./create.ts";

function normalizeRecurrence(input: unknown) {
  const value = snapshotInput(input, ["recurrence"]) as Record<string, unknown>;
  const { frequency, count } = value;
  if (frequency !== "daily" && frequency !== "weekly") {
    throw validationError("invalid_field", frequency, ["recurrence", "frequency"]);
  }
  if (typeof count !== "number" || !Number.isInteger(count) || count < 2 || count > 52) {
    throw validationError("out_of_range", count, ["recurrence", "count"]);
  }
  const timeZone = parseField(value.timeZone as string, ["recurrence", "timeZone"], parseTimeZone);
  return { frequency, count, timeZone } as const;
}

function sameSeriesConfiguration(initial: SlotContext, current: SlotContext): boolean {
  if (initial.bookingType.version !== current.bookingType.version) return false;
  if (initial.resources.length !== current.resources.length) return false;

  return initial.resources.every((resource, index) => {
    const updated = current.resources[index]!;
    return (
      resource.resourceId === updated.resourceId &&
      resource.capacity === updated.capacity &&
      resource.schedule.id === updated.schedule.id &&
      resource.schedule.version === updated.schedule.version
    );
  });
}

async function readSeries<Tx, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  first: Booking,
  expected: { count: number; bookingTypeId: string },
  options?: OperationOptions<Tx>,
): Promise<{ seriesId: string; bookings: Booking<MOut>[] }> {
  const seriesId = first.id;
  if (
    first.seriesId !== seriesId ||
    first.seriesIndex !== 0 ||
    first.tenantId !== tenantId ||
    first.bookingTypeId !== expected.bookingTypeId
  ) {
    throw invalidCommandResult();
  }
  const result = await context.adapter.read.bookings.listSeries!({ tenantId, seriesId }, options);
  const bookings = result?.bookings;
  if (
    !Array.isArray(bookings) ||
    bookings.length !== expected.count ||
    bookings[0]?.id !== seriesId
  ) {
    throw invalidCommandResult();
  }
  const ids = new Set<string>();
  for (const [index, booking] of bookings.entries()) {
    if (
      booking?.tenantId !== tenantId ||
      booking.bookingTypeId !== first.bookingTypeId ||
      booking.seriesId !== seriesId ||
      booking.seriesIndex !== index ||
      typeof booking.id !== "string" ||
      booking.id.length === 0 ||
      ids.has(booking.id)
    ) {
      throw invalidCommandResult();
    }
    ids.add(booking.id);
  }
  return { seriesId, bookings: bookings as Booking<MOut>[] };
}

/** Owns the whole series transaction; each member uses the normal booking admission path. */
export function createBookingRecurring<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut>["createRecurring"] {
  return async (input, options) => {
    input = snapshotInput(input);
    readSchedulingOptions(context, options, "createRecurring");
    const scope = validateOperationOptions(context, options);
    if (scope !== undefined || context.transactionBound) {
      throw validationError("recurring_transaction_unsupported", undefined, [
        "options",
        "transaction",
      ]);
    }

    const { adapter } = context;
    if (
      adapter.capabilities.recurringBookings !== true ||
      !adapter.capabilities.joinTransaction ||
      typeof adapter.transaction !== "function" ||
      typeof adapter.read.bookings.listSeries !== "function"
    ) {
      throw validationError("unsupported_recurring_bookings", adapter.id);
    }

    const recurrence = normalizeRecurrence(input.recurrence);
    const prepared = prepareBookingCreate(context, tenantId, input);
    const claim = await createIdempotency(
      prepared.operation,
      "bookings.createRecurring",
      input.idempotencyKey,
      { ...prepared.request, recurrence },
    );
    const expected = { bookingTypeId: prepared.input.bookingTypeId, count: recurrence.count };
    const replay = await replayIdempotency(context, tenantId, claim);
    if (replay !== null) return readSeries<Tx, MOut>(context, tenantId, replay, expected);

    const { startsAt } = expandRecurrence({ startsAt: prepared.startsAt, recurrence });
    try {
      const metadata: JsonObject[] = [];
      if (context.hooks?.before?.["booking.create"]) {
        for (const start of startsAt)
          metadata.push(await prepareReservationMetadata(context, prepared, start));
      } else {
        const shared = (
          await transformBookingMetadata(prepared.rawMetadata, context.metadata?.booking)
        ).output;
        for (const _start of startsAt) metadata.push(shared);
      }

      const createSeries = async (transaction: Tx, slotContext: SlotContext) => {
        const options = { transaction };
        const seriesId = prepared.operation.generateId("bk");
        let seriesDurationMinutes: number | undefined;
        const bookings: Booking<MOut>[] = [];
        const ids = new Set<string>();
        for (const [index, start] of startsAt.entries()) {
          const { booking, replayed } = await executeBookingCreate(context, prepared, {
            startsAt: start,
            metadata: metadata[index]!,
            idempotency: index === 0 ? claim : null,
            options,
            slotContext,
            series: {
              id: seriesId,
              index,
              firstStart: startsAt[0]!,
              last: index === startsAt.length - 1,
            },
            ...(seriesDurationMinutes === undefined ? {} : { seriesDurationMinutes }),
          });
          if (replayed) {
            if (index !== 0 || claim === null) throw invalidCommandResult();
            return {
              result: await readSeries<Tx, MOut>(context, tenantId, booking, expected, options),
              replayed: true,
            };
          }
          if (
            booking.tenantId !== tenantId ||
            booking.bookingTypeId !== prepared.input.bookingTypeId ||
            booking.seriesId !== seriesId ||
            booking.seriesIndex !== index ||
            ids.has(booking.id) ||
            (index === 0 && booking.id !== seriesId)
          ) {
            throw invalidCommandResult();
          }
          seriesDurationMinutes ??=
            (toEpochMs(booking.endsAt) - toEpochMs(booking.startsAt)) / 60_000;
          ids.add(booking.id);
          bookings.push(booking as Booking<MOut>);
        }

        // READ COMMITTED can see a schedule edit during the series. Discard all occurrences
        // if the configuration used for admission has changed during this transaction attempt.
        const current = await resolveSlotContext(context, tenantId, prepared.input, options);
        if (!sameSeriesConfiguration(slotContext, current)) {
          throw new BookingError(
            "VERSION_CONFLICT",
            "Scheduling configuration changed during series creation",
          );
        }

        return { result: { seriesId, bookings }, replayed: false };
      };
      // Read outside the transaction: storage verifies these versions for every member, and
      // a refusal rolls the whole series back before the next evaluation.
      const committed = await writeUnderCurrentConfiguration(
        prepared.startsAt,
        () => resolveSlotContext(context, tenantId, prepared.input),
        (slotContext) =>
          adapter.transaction!((transaction) => createSeries(transaction, slotContext), {
            deferRecurringEvents: true,
          }),
      );
      if (!committed.replayed) {
        for (const booking of committed.result.bookings) {
          await afterBooking(context, "booking.created", tenantId, booking);
        }
      }
      return committed.result;
    } catch (error) {
      // The owning transaction has rolled back before checking for a competing successful replay.
      const first = await recheckIdempotency(context, tenantId, claim, error);
      return readSeries<Tx, MOut>(context, tenantId, first, expected);
    }
  };
}
