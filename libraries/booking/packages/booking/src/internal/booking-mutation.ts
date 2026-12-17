import { BookingError } from "@makerkit/booking-core";
import type { Booking, BookingEvent } from "@makerkit/booking-core";
import type { BookingCommand } from "../adapter.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { bookingMutationResult, invalidCommandResult } from "./command-result.ts";
import type { ServiceContext } from "./context.ts";

type Create = Extract<BookingCommand, { booking: Booking }>;
type Update = Extract<BookingCommand, { expectedVersion: number; bookingId: string }>;
type Mutation = Create | Update;

/** Hydrate a replay at its current version and a fresh write at its committed version. */
export async function executeBookingMutation<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  command: Mutation,
  options: OperationOptions<Tx> | undefined,
  previous?: Booking,
): Promise<{ booking: Booking; replayed: boolean }> {
  const { adapter } = context;
  const { tenantId } = command;
  if ("bookingId" in command && previous?.version !== command.expectedVersion) {
    throw new BookingError("VERSION_CONFLICT", "Booking changed concurrently");
  }

  const outcome = await adapter.execute(command, options);
  let startsAt = previous?.startsAt;
  if ("booking" in command) startsAt = command.booking.startsAt;
  if (command.type === "booking.reschedule") startsAt = command.startsAt;
  const { id, replayed } = bookingMutationResult(outcome, startsAt, previous?.startsAt);
  if ("bookingId" in command && id !== command.bookingId) throw invalidCommandResult();
  const current = await adapter.read.bookings.get({ tenantId, id }, options);
  if (current === null || current.id !== id || current.tenantId !== tenantId) {
    throw invalidCommandResult();
  }
  const version = "booking" in command ? command.booking.version : command.expectedVersion + 1;
  if (replayed || current.version === version) return { booking: current, replayed };
  if (current.version < version) throw invalidCommandResult();

  // A standalone command may have committed before our read. The event holds the
  // authoritative write time even when a later operation used an earlier clock.
  const { events } = await adapter.read.events.list({ tenantId, bookingId: id }, options);
  const event = events.find((entry) => entry.sequence === version);
  if (
    event?.id !== command.event.id ||
    event.type !== command.event.type ||
    event.tenantId !== tenantId ||
    event.bookingId !== id
  )
    throw invalidCommandResult();

  if ("booking" in command) {
    return { booking: creationSnapshot(command, current, event.at, events), replayed };
  }

  if (!previous) throw invalidCommandResult();
  return { booking: updateSnapshot(command, previous, version, event.at), replayed };
}

function updateSnapshot(
  command: Update,
  previous: Booking,
  version: number,
  updatedAt: string,
): Booking {
  const original = { ...previous, version, updatedAt };
  if (command.type === "booking.reschedule") {
    return {
      ...original,
      bookingTypeId: command.transfer?.bookingTypeId ?? original.bookingTypeId,
      startsAt: command.startsAt,
      endsAt: command.endsAt,
      allocations: command.allocations,
    };
  }
  const cancellation = command.cancellation && { ...command.cancellation, at: updatedAt };
  return { ...original, status: command.status, cancellation };
}

function creationSnapshot(
  command: Create,
  current: Booking,
  updatedAt: string,
  events: BookingEvent[],
): Booking {
  const resourceIds = originalResourceIds(current, events);
  const proposed = new Map(command.booking.allocations.map((entry) => [entry.resourceId, entry]));
  const allocations = resourceIds.map((resourceId) => {
    const allocation = typeof resourceId === "string" ? proposed.get(resourceId) : undefined;
    if (!allocation) throw invalidCommandResult();
    return allocation;
  });
  return {
    ...current,
    bookingTypeId: command.booking.bookingTypeId,
    status: command.booking.status,
    version: command.booking.version,
    startsAt: command.booking.startsAt,
    endsAt: command.booking.endsAt,
    cancellation: command.booking.cancellation,
    allocations,
    updatedAt,
  };
}

function originalResourceIds(current: Booking, events: BookingEvent[]): readonly unknown[] {
  // The first transfer records the resources used before any transfer, including the round-robin winner.
  for (const event of events.toSorted((left, right) => left.sequence - right.sequence)) {
    const from = event.payload.from;
    if (
      event.type === "rescheduled" &&
      from &&
      typeof from === "object" &&
      "resourceIds" in from &&
      Array.isArray(from.resourceIds)
    ) {
      return from.resourceIds;
    }
  }
  return current.allocations.map(({ resourceId }) => resourceId);
}
