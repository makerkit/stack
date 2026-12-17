import { quoteIdent } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";

/** Fixed instants for raw schema tests, independent of the server time zone. */
export const allocationTimes = {
  startsAt: "2026-02-10T09:00:00.000Z",
  endsAt: "2026-02-10T09:30:00.000Z",
} as const;

/** Seeds two tenants with shared IDs plus tenant-exclusive FK targets; no allocations. */
export async function seedSchema(client: Client, schema: string): Promise<void> {
  const s = quoteIdent(schema);
  for (const tenant of ["a", "b"]) {
    await client.query(
      `INSERT INTO ${s}.resources (tenant_id, id, kind, name)
       VALUES ($1, 'r', 'person', 'Host'), ($1, 'r2', 'room', 'Room'),
              ($1, $2, 'person', 'Tenant-only host')`,
      [tenant, `${tenant}-resource`],
    );
    await client.query(
      `INSERT INTO ${s}.schedules (tenant_id, id, resource_id, name, time_zone)
       VALUES ($1, 'shared', NULL, 'Shared', 'UTC'),
              ($1, $2, 'r', 'Personal', 'America/New_York')`,
      [tenant, `${tenant}-schedule`],
    );
    await client.query(
      `INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes)
       VALUES ($1, 'bt', 'Appointment', 30), ($1, $2, 'Tenant-only appointment', 30)`,
      [tenant, `${tenant}-type`],
    );
    for (const id of ["b1", "b2", "b3", `${tenant}-booking`]) {
      await client.query(
        `INSERT INTO ${s}.bookings
           (tenant_id, id, booking_type_id, status, starts_at, ends_at)
         VALUES ($1, $2, 'bt', 'confirmed', $3, $4)`,
        [tenant, id, allocationTimes.startsAt, allocationTimes.endsAt],
      );
    }
  }
}

/** Inserts an allocation without availability checks or conflict suppression. */
export async function insertAllocation(
  client: Client,
  schema: string,
  input: {
    id: string;
    bookingId?: string;
    tenantId?: string;
    resourceId?: string;
    startsAt?: string;
    endsAt?: string;
    blockedStartsAt?: string;
    blockedEndsAt?: string;
    blocking?: boolean;
  },
): Promise<void> {
  const startsAt = input.startsAt ?? allocationTimes.startsAt;
  const endsAt = input.endsAt ?? allocationTimes.endsAt;
  await client.query(
    `INSERT INTO ${quoteIdent(schema)}.allocations
       (tenant_id, id, booking_id, resource_id, starts_at, ends_at,
        blocked_starts_at, blocked_ends_at, blocking)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      input.tenantId ?? "a",
      input.id,
      input.bookingId ?? "b1",
      input.resourceId ?? "r",
      startsAt,
      endsAt,
      input.blockedStartsAt ?? startsAt,
      input.blockedEndsAt ?? endsAt,
      input.blocking ?? true,
    ],
  );
}
