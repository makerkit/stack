import type { MigrationClient } from "./session.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";

/** Populate each table whose timestamp constraints the precision suite exercises. */
export async function seedTimestampRows(client: MigrationClient, schema: string) {
  const s = quoteSchemaName(schema);
  await client.query(`
INSERT INTO ${s}.resources (tenant_id, id, kind, name, metadata)
VALUES ('precision', 'r', 'person', 'Host', '{"preserve":true}');
INSERT INTO ${s}.schedules (tenant_id, id, resource_id, name, time_zone)
VALUES ('precision', 's', NULL, 'Shared', 'America/New_York');
INSERT INTO ${s}.booking_types (tenant_id, id, slug, name, duration_minutes)
VALUES ('precision', 'type', 'appointment', 'Appointment', 30);
INSERT INTO ${s}.bookings (tenant_id, id, booking_type_id, status, starts_at, ends_at)
VALUES ('precision', 'b', 'type', 'confirmed', '2026-02-10T09:00:00.000Z', '2026-02-10T09:30:00.000Z');
INSERT INTO ${s}.allocations
  (tenant_id, id, booking_id, resource_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, blocking)
VALUES ('precision', 'a', 'b', 'r', '2026-02-10T09:00:00.000Z', '2026-02-10T09:30:00.000Z',
  '2026-02-10T08:55:00.000Z', '2026-02-10T09:35:00.000Z', true);
INSERT INTO ${s}.booking_events (sequence, tenant_id, id, booking_id, type, payload, occurred_at)
VALUES (1, 'precision', 'event', 'b', 'created', '{"preserve":true}', '2026-02-01T00:00:00.000Z');
INSERT INTO ${s}.idempotency_keys
  (tenant_id, scope, key, request_hash, booking_id, created_at, expires_at)
VALUES ('precision', 'create', 'request', 'fixed-hash', 'b', '2026-02-01T00:00:00.000Z', '2026-02-02T00:00:00.000Z');
`);
}
