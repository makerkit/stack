/**
 * Drizzle storage metadata for supported read-only queries and joins.
 *
 * These ordinary table objects do not enforce read-only access or authorization.
 * Typed writes bypass command invariants, such as allocations unrelated to their booking; this metadata is read-only by contract.
 * Writes belong to booking commands. SQL migrations remain authoritative: never
 * export these objects from drizzle-kit generation inputs, and exclude the booking
 * schema from its schemaFilter. The exclusion constraint, overlap GiST index,
 * extension, command function and grants are SQL-owned and are not represented here.
 *
 * Dates and timestamptz columns use string mode. Direct query results retain
 * Drizzle's storage representation, rather than the adapter's canonical UTC output.
 * Every application join must match tenantId as well as the entity identifier.
 *
 * @example
 * ```ts
 * import { and, eq } from 'drizzle-orm';
 * import { bookings, bookingTypes } from '@makerkit/booking-drizzle/schema';
 *
 * const rows = await db.select().from(bookings).innerJoin(bookingTypes, and(
 *   eq(bookings.tenantId, bookingTypes.tenantId),
 *   eq(bookings.bookingTypeId, bookingTypes.id),
 * )).where(eq(bookings.tenantId, authorizedTenantId));
 * ```
 *
 * @packageDocumentation
 */
import { validateSchemaName } from "./schema/schema-name.ts";
import { createBookingTables } from "./schema/tables.ts";

/** The concrete Drizzle storage table types used for read-only joins. */
export type BookingDrizzleSchema = ReturnType<typeof createBookingTables>;

/**
 * Creates read-only query metadata for a dedicated booking schema, defaulting to
 * `booking`. Preserves custom identifier case and validates it without database I/O.
 * SQL migrations must install the schema separately; this function installs no DDL.
 *
 * @example
 * ```ts
 * const { bookings } = createBookingSchema({ schema: 'Booking_Custom' });
 * const rows = await db.select().from(bookings)
 *   .where(eq(bookings.tenantId, authorizedTenantId));
 * ```
 */
export function createBookingSchema(options?: { schema?: string }): BookingDrizzleSchema {
  return createBookingTables(validateSchemaName(options?.schema));
}

const defaultSchema = createBookingSchema();

/** Read-only resource storage metadata in the default booking schema. */
export const resources = defaultSchema.resources;

/** Resource closures include private staff reasons. Authorize staff before selecting them. */
export const resourceBlocks = defaultSchema.resourceBlocks;

/** Read-only schedule storage metadata in the default booking schema. */
export const schedules = defaultSchema.schedules;

/** Read-only weekly rule storage metadata in the default booking schema. */
export const scheduleRules = defaultSchema.scheduleRules;

/** Read-only date override metadata; local dates are YYYY-MM-DD strings. */
export const scheduleOverrides = defaultSchema.scheduleOverrides;

/** Read-only booking type storage metadata in the default booking schema. */
export const bookingTypes = defaultSchema.bookingTypes;

/** Read-only assignment metadata with tenant-qualified composite references. */
export const bookingTypeAssignments = defaultSchema.bookingTypeAssignments;

/** Read-only booking metadata; timestamps retain Drizzle's string representation. */
export const bookings = defaultSchema.bookings;

/** Read-only allocation metadata; the SQL-owned exclusion constraint is omitted. */
export const allocations = defaultSchema.allocations;

/** Read-only attendee storage metadata in the default booking schema. */
export const attendees = defaultSchema.attendees;

/** Read-only event storage metadata; payloads retain their JSON storage shape. */
export const bookingEvents = defaultSchema.bookingEvents;

/** Read-only idempotency storage metadata in the default booking schema. */
export const idempotencyKeys = defaultSchema.idempotencyKeys;

/** Read-only migration ledger metadata; migrations remain SQL-owned. */
export const schemaMigrations = defaultSchema.schemaMigrations;

/** Read-only tenant event-head storage metadata in the default booking schema. */
export const bookingEventHeads = defaultSchema.bookingEventHeads;

/** Read-only webhook consumer cursor metadata in the default booking schema. */
export const bookingWebhookCursors = defaultSchema.bookingWebhookCursors;
