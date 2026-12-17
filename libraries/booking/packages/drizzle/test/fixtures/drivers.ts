import type { BookingCommand } from "@makerkit/booking/adapter";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

/** Isolated schema shared by the sequential US011 driver fixtures. */
export const driverSchema = "us011_drivers";

/** Exact millisecond instants, including the New York repeated fall hour. */
export const driverStart = "2026-11-01T05:30:00.123Z";

/** Distinct end instant in the repeated fall hour. */
export const driverEnd = "2026-11-01T06:30:00.456Z";

/** SQL-looking JSON remains bound data across both Drizzle drivers. */
export const driverMetadata = {
  label: "O'Reilly \\ 東京 $1; SELECT pg_sleep(10); --",
  nested: { values: [null, true, "two"] },
};

type Session = { execute(query: SQL): PromiseLike<unknown> };

/** Seeds references only; production SQL migrations own all booking DDL. */
export async function seedDriver(database: Session): Promise<void> {
  await database.execute(sql`
    INSERT INTO us011_drivers.resources (tenant_id, id, kind, name)
    VALUES ('driver-tenant', 'host', 'person', 'Host')
  `);
  await database.execute(sql`
    INSERT INTO us011_drivers.booking_types (tenant_id, id, name, duration_minutes)
    VALUES ('driver-tenant', 'visit', 'Visit', 60)
  `);
  await database.execute(sql`
    CREATE TABLE us011_drivers.application_rows (id text PRIMARY KEY)
  `);
}

/** Builds an original C39/D7 overlap fixture with nullable attendee fields. */
export function driverBooking(id: string): Extract<BookingCommand, { type: "booking.create" }> {
  return {
    type: "booking.create",
    tenantId: "driver-tenant",
    idempotency: {
      scope: "create",
      key: id,
      requestHash: id,
      expiresAt: "9999-01-01T00:00:00.000Z",
    },
    booking: {
      id,
      tenantId: "driver-tenant",
      bookingTypeId: "visit",
      status: "confirmed",
      startsAt: driverStart,
      endsAt: driverEnd,
      version: 1,
      metadata: driverMetadata,
      cancellation: null,
      createdAt: driverStart,
      updatedAt: driverStart,
      allocations: [
        {
          resourceId: "host",
          startsAt: driverStart,
          endsAt: driverEnd,
          blockedStartsAt: driverStart,
          blockedEndsAt: driverEnd,
        },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          role: "guest",
          timeZone: null,
          externalId: null,
          metadata: driverMetadata,
        },
      ],
    },
    event: {
      id: `${id}:created`,
      tenantId: "driver-tenant",
      bookingId: id,
      type: "created",
      at: driverStart,
      payload: driverMetadata,
    },
  };
}

/** Checks every command-local table so failed commands cannot leave orphan rows. */
export const driverCounts = sql`
  SELECT
    (SELECT count(*)::int FROM us011_drivers.bookings) AS bookings,
    (SELECT count(*)::int FROM us011_drivers.allocations) AS allocations,
    (SELECT count(*)::int FROM us011_drivers.attendees) AS attendees,
    (SELECT count(*)::int FROM us011_drivers.booking_events) AS events,
    (SELECT count(*)::int FROM us011_drivers.idempotency_keys) AS keys,
    (SELECT count(*)::int FROM us011_drivers.application_rows) AS application
`;

/** Expected counts for an empty transaction or one complete command. */
export function expectedDriverCounts(commands: number, application: number) {
  return [
    {
      bookings: commands,
      allocations: commands,
      attendees: commands,
      events: commands,
      keys: commands,
      application,
    },
  ];
}

/** Injects failure after the booking and allocation writes, inside the command savepoint. */
export async function installLateDriverFailure(database: Session): Promise<void> {
  await database.execute(sql`
    CREATE FUNCTION us011_drivers.fail_event() RETURNS trigger
    LANGUAGE plpgsql AS $body$
    BEGIN
      RAISE EXCEPTION 'private injected driver failure';
    END
    $body$
  `);
  await database.execute(sql`
    CREATE TRIGGER fail_event BEFORE INSERT ON us011_drivers.booking_events
    FOR EACH ROW EXECUTE FUNCTION us011_drivers.fail_event()
  `);
}
