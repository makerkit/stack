import { normalizeResourceIds } from "../../internal/resource-filter.ts";
import { bookingClaimId, invalidCommandResult } from "../../internal/command-result.ts";
import { BookingError, isBookingStatus, parseInstant, parseInterval } from "@makerkit/booking-core";
import type { Booking, JsonObject } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { validatePagination } from "../../internal/pagination.ts";
import {
  assertIdentifier,
  parseField,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { BookingsNamespace, ListBookingsInput } from "../../namespaces/bookings.ts";
import type { OperationOptions } from "../../options.ts";

function normalizeFilters(input: ListBookingsInput) {
  if (input.resourceId !== undefined) {
    assertIdentifier(input.resourceId, ["resourceId"]);
  }

  if (input.bookingTypeId !== undefined) {
    assertIdentifier(input.bookingTypeId, ["bookingTypeId"]);
  }

  if (input.status !== undefined && !isBookingStatus(input.status)) {
    throw validationError("invalid_field", input.status, ["status"]);
  }

  let range;
  if (input.range !== undefined) {
    const value = snapshotInput(input.range, ["range"]);
    const startsAt = parseField(value.from, ["range", "from"], parseInstant);
    const endsAt = parseField(value.to, ["range", "to"], parseInstant);
    range = parseField({ startsAt, endsAt }, ["range"], parseInterval);
  }

  return {
    ...(input.resourceIds === undefined ? {} : { resourceIds: normalizeResourceIds(input) }),
    ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
    ...(input.bookingTypeId === undefined ? {} : { bookingTypeId: input.bookingTypeId }),
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(range === undefined ? {} : { range }),
  };
}

async function readBooking<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  id: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Booking> {
  const booking = await context.adapter.read.bookings.get({ tenantId, id }, options);
  if (booking === null) {
    throw new BookingError("NOT_FOUND", "Booking not found");
  }

  if (booking.id !== id || booking.tenantId !== tenantId) throw invalidCommandResult();
  return booking;
}

export async function readSeries<Tx, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  first: Booking,
  expected: { count?: number; bookingTypeId: string },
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
    bookings.length < 2 ||
    bookings.length > 52 ||
    (expected.count !== undefined && bookings.length !== expected.count) ||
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

/** Reads tenant-local bookings and committed history without transforming stored metadata. */
export function createBookingRead<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): Pick<BookingsNamespace<Tx, MIn, MOut>, "get" | "list" | "history" | "reconcile"> {
  return {
    reconcile: async (input, options) => {
      const { operation, idempotencyKey } = snapshotInput(input);
      if (
        ![
          "create",
          "hold",
          "confirm",
          "approve",
          "reject",
          "cancel",
          "reschedule",
          "createRecurring",
        ].includes(operation)
      )
        throw validationError("invalid_field", operation, ["operation"]);
      assertIdentifier(idempotencyKey, ["idempotencyKey"]);
      options = validateOperationOptions(context, options);
      createOperationContext(context, tenantId);
      if (context.transactionBound || options?.transaction !== undefined)
        throw validationError("transaction_unsupported", undefined, ["options", "transaction"]);
      const scope = `bookings.${operation}`;
      const record = await context.adapter.read.idempotency.find(
        { tenantId, scope, key: idempotencyKey },
        options,
      );
      if (record === null) return { status: "unknown" };
      const bookingId = bookingClaimId(record, scope, idempotencyKey);
      if (operation === "createRecurring") {
        if (!context.adapter.read.bookings.listSeries) throw invalidCommandResult();
        const first = await readBooking(context, tenantId, bookingId, options);
        const { bookings } = await readSeries(
          context,
          tenantId,
          first,
          { bookingTypeId: first.bookingTypeId },
          options,
        );
        return {
          status: "committed",
          bookingId: first.id,
          seriesBookingIds: bookings.map((b) => b.id),
        };
      }
      return { status: "committed", bookingId };
    },
    get: async (input, options) => {
      input = snapshotInput(input);
      assertIdentifier(input.id, ["id"]);
      options = validateOperationOptions(context, options);
      createOperationContext(context, tenantId);

      return (await readBooking(context, tenantId, input.id, options)) as Booking<MOut>;
    },
    list: async (input = {}, options) => {
      input = snapshotInput(input);
      const pagination = validatePagination(input);
      const filters = normalizeFilters(input);
      if (filters.resourceIds && context.adapter.capabilities.multiResourceList !== true)
        throw validationError("invalid_adapter", undefined, ["resourceIds"]);
      options = validateOperationOptions(context, options);
      createOperationContext(context, tenantId);

      // Ordering and cursor validation belong to the adapter, including filter binding.
      const page = await context.adapter.read.bookings.list(
        { tenantId, ...filters, ...pagination },
        options,
      );

      return { items: page.items as Booking<MOut>[], nextCursor: page.nextCursor };
    },
    history: async (input, options) => {
      input = snapshotInput(input);
      assertIdentifier(input.id, ["id"]);
      options = validateOperationOptions(context, options);
      createOperationContext(context, tenantId);

      // An empty event list alone cannot distinguish a missing tenant-local booking.
      await readBooking(context, tenantId, input.id, options);

      return context.adapter.read.events.list({ tenantId, bookingId: input.id }, options);
    },
  };
}
