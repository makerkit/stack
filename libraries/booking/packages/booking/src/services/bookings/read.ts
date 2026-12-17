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

  return booking;
}

/** Reads tenant-local bookings and committed history without transforming stored metadata. */
export function createBookingRead<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): Pick<BookingsNamespace<Tx, MIn, MOut>, "get" | "list" | "history"> {
  return {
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
