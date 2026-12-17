import type { BookingCommand } from "@makerkit/booking/adapter";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const startsAt = "2026-02-10T09:00:00.000Z";
const endsAt = "2026-02-10T09:30:00.000Z";

/** Seeds tenant-local references for the driver recipes in their isolated schema. */
export async function seedDriverReferences(executor: SqlExecutor): Promise<void> {
  await executor.query(
    `INSERT INTO booking.resources (tenant_id, id, kind, name)
     VALUES ($1, $2, 'person', $3)`,
    ["driver-tenant", "host", "Host's calendar"],
  );
  await executor.query(
    `INSERT INTO booking.booking_types (tenant_id, id, name, duration_minutes)
     VALUES ($1, $2, $3, 30)`,
    ["driver-tenant", "visit", "Visit"],
  );
}

/** Builds a fixed overlapping create command. */
export function driverBooking(id: string): Extract<BookingCommand, { type: "booking.create" }> {
  return {
    type: "booking.create",
    tenantId: "driver-tenant",
    idempotency: null,
    booking: {
      id,
      tenantId: "driver-tenant",
      bookingTypeId: "visit",
      status: "confirmed",
      startsAt,
      endsAt,
      version: 1,
      metadata: { note: "Bound ' quote; $1 stays data" },
      cancellation: null,
      createdAt: startsAt,
      updatedAt: startsAt,
      allocations: [
        { resourceId: "host", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
      ],
      attendees: [],
    },
    event: {
      id: `${id}:created`,
      tenantId: "driver-tenant",
      bookingId: id,
      type: "created",
      at: startsAt,
      payload: { v: 1 },
    },
  };
}
