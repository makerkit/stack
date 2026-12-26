import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { PgTableExtraConfigValue } from "drizzle-orm/pg-core";

// Storage timestamps remain strings; domain timestamp normalization belongs to the adapter.
function instant(name: string) {
  return timestamp(name, { withTimezone: true, mode: "string" });
}

/** Builds storage table metadata only; SQL migrations own DDL and exclusion constraints. */
export function createBookingTables(schemaName: string) {
  const schema = pgSchema(schemaName);

  const resources = schema.table(
    "resources",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      kind: text("kind").notNull(),
      capacity: integer("capacity").notNull().default(1),
      name: text("name").notNull(),
      defaultScheduleId: text("default_schedule_id"),
      metadata: jsonb("metadata")
        .notNull()
        .default(sql`'{}'::jsonb`),
      archivedAt: instant("archived_at"),
      createdAt: instant("created_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      updatedAt: instant("updated_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      version: integer("version").notNull().default(1),
    },
    // The explicit metadata return type preserves column inference across circular foreign keys.
    (table): PgTableExtraConfigValue[] => [
      check(
        "resources_capacity_check",
        sql`((${table.capacity} >= 1) AND (${table.capacity} <= 32767))`,
      ),
      check(
        "resources_archived_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.archivedAt}) = ${table.archivedAt})`,
      ),
      check(
        "resources_created_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.createdAt}) = ${table.createdAt})`,
      ),
      foreignKey({
        name: "resources_default_schedule_fk",
        columns: [table.tenantId, table.defaultScheduleId],
        foreignColumns: [schedules.tenantId, schedules.id],
      }),
      primaryKey({ name: "resources_pkey", columns: [table.tenantId, table.id] }),
      index("resources_default_schedule_idx")
        .on(table.tenantId, table.defaultScheduleId)
        .where(sql`${table.defaultScheduleId} IS NOT NULL`),
      index("resources_page_idx").on(table.tenantId, sql`${table.id} COLLATE "C"`),
      check(
        "resources_updated_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.updatedAt}) = ${table.updatedAt})`,
      ),
      check("resources_version_check", sql`(${table.version} > 0)`),
    ],
  );

  const resourceBlocks = schema.table(
    "resource_blocks",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      resourceId: text("resource_id").notNull(),
      startsAt: instant("starts_at").notNull(),
      endsAt: instant("ends_at"),
      reason: text("reason"),
      cancelledAt: instant("cancelled_at"),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "resource_blocks_starts_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.startsAt}) = ${table.startsAt})`,
      ),
      check(
        "resource_blocks_check",
        sql`((date_trunc('milliseconds'::text, ${table.endsAt}) = ${table.endsAt}) AND (${table.endsAt} > ${table.startsAt}))`,
      ),
      check(
        "resource_blocks_cancelled_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.cancelledAt}) = ${table.cancelledAt})`,
      ),
      index("resource_blocks_by_resource").on(
        table.tenantId,
        table.resourceId,
        table.startsAt,
        sql`${table.id} COLLATE "C"`,
      ),
      primaryKey({ name: "resource_blocks_pkey", columns: [table.tenantId, table.id] }),
      foreignKey({
        name: "resource_blocks_tenant_id_resource_id_fkey",
        columns: [table.tenantId, table.resourceId],
        foreignColumns: [resources.tenantId, resources.id],
      }),
    ],
  );

  const schedules = schema.table(
    "schedules",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      resourceId: text("resource_id"),
      name: text("name").notNull(),
      timeZone: text("time_zone").notNull(),
      createdAt: instant("created_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      updatedAt: instant("updated_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      version: integer("version").notNull().default(1),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "schedules_created_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.createdAt}) = ${table.createdAt})`,
      ),
      primaryKey({ name: "schedules_pkey", columns: [table.tenantId, table.id] }),
      foreignKey({
        name: "schedules_tenant_id_resource_id_fkey",
        columns: [table.tenantId, table.resourceId],
        foreignColumns: [resources.tenantId, resources.id],
      }),
      check(
        "schedules_updated_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.updatedAt}) = ${table.updatedAt})`,
      ),
      check("schedules_version_check", sql`(${table.version} > 0)`),
      index("schedules_resource_idx").on(table.tenantId, table.resourceId),
      index("schedules_page_idx").on(table.tenantId, sql`${table.id} COLLATE "C"`),
    ],
  );

  const scheduleRules = schema.table(
    "schedule_rules",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      scheduleId: text("schedule_id").notNull(),
      weekday: smallint("weekday").notNull(),
      startMinute: smallint("start_minute").notNull(),
      endMinute: smallint("end_minute").notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      check("schedule_rules_check", sql`(${table.endMinute} > ${table.startMinute})`),
      check(
        "schedule_rules_end_minute_check",
        sql`((${table.endMinute} >= 1) AND (${table.endMinute} <= 1440))`,
      ),
      primaryKey({ name: "schedule_rules_pkey", columns: [table.tenantId, table.id] }),
      check(
        "schedule_rules_start_minute_check",
        sql`((${table.startMinute} >= 0) AND (${table.startMinute} <= 1439))`,
      ),
      foreignKey({
        name: "schedule_rules_tenant_id_schedule_id_fkey",
        columns: [table.tenantId, table.scheduleId],
        foreignColumns: [schedules.tenantId, schedules.id],
      }).onDelete("cascade"),
      check(
        "schedule_rules_weekday_check",
        sql`((${table.weekday} >= 1) AND (${table.weekday} <= 7))`,
      ),
      index("schedule_rules_schedule_idx").on(table.tenantId, table.scheduleId),
    ],
  );

  const scheduleOverrides = schema.table(
    "schedule_overrides",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      scheduleId: text("schedule_id").notNull(),
      date: date("date", { mode: "string" }).notNull(),
      startMinute: smallint("start_minute"),
      endMinute: smallint("end_minute"),
      mode: text("mode").notNull().default("replace"),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "schedule_overrides_check",
        sql`((${table.startMinute} IS NULL) = (${table.endMinute} IS NULL))`,
      ),
      check(
        "schedule_overrides_check1",
        sql`((${table.endMinute} IS NULL) OR (${table.endMinute} > ${table.startMinute}))`,
      ),
      check("schedule_overrides_date_check", sql`(${table.date} >= '0001-01-01'::date)`),
      check(
        "schedule_overrides_end_minute_check",
        sql`((${table.endMinute} >= 1) AND (${table.endMinute} <= 1440))`,
      ),
      check("schedule_overrides_mode_check", sql`(${table.mode} = 'replace'::text)`),
      primaryKey({ name: "schedule_overrides_pkey", columns: [table.tenantId, table.id] }),
      check(
        "schedule_overrides_start_minute_check",
        sql`((${table.startMinute} >= 0) AND (${table.startMinute} <= 1439))`,
      ),
      foreignKey({
        name: "schedule_overrides_tenant_id_schedule_id_fkey",
        columns: [table.tenantId, table.scheduleId],
        foreignColumns: [schedules.tenantId, schedules.id],
      }).onDelete("cascade"),
      index("schedule_overrides_schedule_date_idx").on(
        table.tenantId,
        table.scheduleId,
        table.date,
      ),
    ],
  );

  const bookingTypes = schema.table(
    "booking_types",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      slug: text("slug"),
      name: text("name").notNull(),
      durationMinutes: integer("duration_minutes").notNull(),
      slotIntervalMinutes: integer("slot_interval_minutes"),
      bufferBeforeMinutes: integer("buffer_before_minutes").notNull().default(0),
      bufferAfterMinutes: integer("buffer_after_minutes").notNull().default(0),
      minNoticeMinutes: integer("min_notice_minutes").notNull().default(0),
      requiresConfirmation: boolean("requires_confirmation").notNull().default(false),
      assignmentStrategy: text("assignment_strategy").notNull().default("collective"),
      lastAwardedResourceId: text("last_awarded_resource_id"),
      perDayLimit: integer("per_day_limit"),
      perWeekLimit: integer("per_week_limit"),
      limitTimeZone: text("limit_time_zone"),
      bookingWindow: jsonb("booking_window")
        .notNull()
        .default(sql`'{"days": 365, "kind": "rolling"}'::jsonb`),
      metadata: jsonb("metadata")
        .notNull()
        .default(sql`'{}'::jsonb`),
      archivedAt: instant("archived_at"),
      createdAt: instant("created_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      updatedAt: instant("updated_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      version: integer("version").notNull().default(1),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "booking_types_per_day_limit_check",
        sql`((${table.perDayLimit} >= 1) AND (${table.perDayLimit} <= 32767))`,
      ),
      check(
        "booking_types_per_week_limit_check",
        sql`((${table.perWeekLimit} >= 1) AND (${table.perWeekLimit} <= 32767))`,
      ),
      check(
        "booking_types_limit_time_zone_check",
        sql`((${table.limitTimeZone} IS NULL) OR (((length(${table.limitTimeZone}) >= 1) AND (length(${table.limitTimeZone}) <= 64)) AND ((${table.perDayLimit} IS NOT NULL) OR (${table.perWeekLimit} IS NOT NULL))))`,
      ),
      check(
        "booking_types_assignment_strategy_check",
        sql`(${table.assignmentStrategy} = ANY (ARRAY['collective'::text, 'round-robin'::text]))`,
      ),
      check(
        "booking_types_archived_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.archivedAt}) = ${table.archivedAt})`,
      ),
      check("booking_types_buffer_after_minutes_check", sql`(${table.bufferAfterMinutes} >= 0)`),
      check("booking_types_buffer_before_minutes_check", sql`(${table.bufferBeforeMinutes} >= 0)`),
      check(
        "booking_types_created_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.createdAt}) = ${table.createdAt})`,
      ),
      check("booking_types_duration_minutes_check", sql`(${table.durationMinutes} > 0)`),
      // 366 days; the booking duration cap (ADR-0021).
      check("booking_types_duration_minutes_check1", sql`(${table.durationMinutes} <= 527040)`),
      check("booking_types_min_notice_minutes_check", sql`(${table.minNoticeMinutes} >= 0)`),
      primaryKey({ name: "booking_types_pkey", columns: [table.tenantId, table.id] }),
      index("booking_types_page_idx").on(table.tenantId, sql`${table.id} COLLATE "C"`),
      check("booking_types_slot_interval_minutes_check", sql`(${table.slotIntervalMinutes} > 0)`),
      check(
        "booking_types_updated_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.updatedAt}) = ${table.updatedAt})`,
      ),
      check("booking_types_version_check", sql`(${table.version} > 0)`),
      uniqueIndex("booking_types_slug_unique")
        .on(table.tenantId, table.slug)
        .where(sql`${table.slug} IS NOT NULL`),
    ],
  );

  const bookingTypeAssignments = schema.table(
    "booking_type_assignments",
    {
      tenantId: text("tenant_id").notNull(),
      bookingTypeId: text("booking_type_id").notNull(),
      resourceId: text("resource_id").notNull(),
      scheduleId: text("schedule_id"),
    },
    (table): PgTableExtraConfigValue[] => [
      primaryKey({
        name: "booking_type_assignments_pkey",
        columns: [table.tenantId, table.bookingTypeId, table.resourceId],
      }),
      foreignKey({
        name: "booking_type_assignments_tenant_id_booking_type_id_fkey",
        columns: [table.tenantId, table.bookingTypeId],
        foreignColumns: [bookingTypes.tenantId, bookingTypes.id],
      }).onDelete("cascade"),
      foreignKey({
        name: "booking_type_assignments_tenant_id_resource_id_fkey",
        columns: [table.tenantId, table.resourceId],
        foreignColumns: [resources.tenantId, resources.id],
      }),
      foreignKey({
        name: "booking_type_assignments_tenant_id_schedule_id_fkey",
        columns: [table.tenantId, table.scheduleId],
        foreignColumns: [schedules.tenantId, schedules.id],
      }),
      index("booking_type_assignments_resource_idx").on(table.tenantId, table.resourceId),
      index("booking_type_assignments_schedule_idx")
        .on(table.tenantId, table.scheduleId)
        .where(sql`${table.scheduleId} IS NOT NULL`),
    ],
  );

  const bookings = schema.table(
    "bookings",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      bookingTypeId: text("booking_type_id").notNull(),
      seriesId: text("series_id"),
      seriesIndex: integer("series_index"),
      status: text("status").notNull(),
      startsAt: instant("starts_at").notNull(),
      endsAt: instant("ends_at").notNull(),
      version: integer("version").notNull().default(1),
      metadata: jsonb("metadata")
        .notNull()
        .default(sql`'{}'::jsonb`),
      approvalRequired: boolean("approval_required").notNull().default(false),
      holdExpiresAt: instant("hold_expires_at"),
      cancelledAt: instant("cancelled_at"),
      cancellationReason: text("cancellation_reason"),
      createdAt: instant("created_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      updatedAt: instant("updated_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "bookings_series_membership_check",
        sql`(((${table.seriesId} IS NULL) AND (${table.seriesIndex} IS NULL)) OR ((${table.seriesId} IS NOT NULL) AND (length(${table.seriesId}) > 0) AND (${table.seriesIndex} IS NOT NULL) AND ((${table.seriesIndex} >= 0) AND (${table.seriesIndex} <= 51)) AND ((${table.seriesIndex} = 0) = (${table.seriesId} = ${table.id}))))`,
      ),
      check(
        "bookings_hold_expires_at_check",
        sql`(${table.holdExpiresAt} = date_trunc('milliseconds'::text, ${table.holdExpiresAt}))`,
      ),
      index("bookings_due_holds_idx")
        .on(table.tenantId, table.holdExpiresAt, sql`${table.id} COLLATE "C"`)
        .where(sql`((${table.status} = 'held'::text) AND (${table.holdExpiresAt} IS NOT NULL))`),
      uniqueIndex("bookings_series_member_idx")
        .on(table.tenantId, table.seriesId, table.seriesIndex)
        .where(sql`(${table.seriesId} IS NOT NULL)`),
      index("bookings_limit_type_idx")
        .on(table.tenantId, table.bookingTypeId)
        .where(
          sql`(${table.status} = ANY (ARRAY['held'::text, 'pending'::text, 'confirmed'::text]))`,
        ),
      check(
        "bookings_cancelled_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.cancelledAt}) = ${table.cancelledAt})`,
      ),
      check("bookings_check", sql`(${table.endsAt} > ${table.startsAt})`),
      check(
        "bookings_created_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.createdAt}) = ${table.createdAt})`,
      ),
      check(
        "bookings_ends_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.endsAt}) = ${table.endsAt})`,
      ),
      primaryKey({ name: "bookings_pkey", columns: [table.tenantId, table.id] }),
      check(
        "bookings_starts_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.startsAt}) = ${table.startsAt})`,
      ),
      check(
        "bookings_status_check",
        sql`(
          ${table.status} = 'held'::text
          OR ${table.status} = 'pending'::text
          OR ${table.status} = 'confirmed'::text
          OR ${table.status} = 'cancelled'::text
          OR ${table.status} = 'rejected'::text
          OR ${table.status} = 'expired'::text
        )`,
      ),
      foreignKey({
        name: "bookings_tenant_id_booking_type_id_fkey",
        columns: [table.tenantId, table.bookingTypeId],
        foreignColumns: [bookingTypes.tenantId, bookingTypes.id],
      }),
      check(
        "bookings_updated_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.updatedAt}) = ${table.updatedAt})`,
      ),
      index("bookings_starts_at_idx").on(table.tenantId, table.startsAt),
      index("bookings_page_idx").on(table.tenantId, table.startsAt, sql`${table.id} COLLATE "C"`),
    ],
  );

  const allocations = schema.table(
    "allocations",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      bookingId: text("booking_id").notNull(),
      resourceId: text("resource_id").notNull(),
      startsAt: instant("starts_at").notNull(),
      endsAt: instant("ends_at").notNull(),
      blockedStartsAt: instant("blocked_starts_at").notNull(),
      blockedEndsAt: instant("blocked_ends_at").notNull(),
      blocking: boolean("blocking").notNull(),
      seats: integer("seats").notNull().default(1),
      capacityMode: text("capacity_mode").notNull().default("exclusive"),
    },
    (table): PgTableExtraConfigValue[] => [
      check("allocations_seats_check", sql`((${table.seats} >= 1) AND (${table.seats} <= 32767))`),
      check(
        "allocations_capacity_mode_check",
        sql`(${table.capacityMode} = ANY (ARRAY['exclusive'::text, 'shared'::text]))`,
      ),
      check(
        "allocations_shared_nonblocking_check",
        sql`((${table.capacityMode} <> 'shared'::text) OR (NOT ${table.blocking}))`,
      ),
      check(
        "allocations_blocked_ends_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.blockedEndsAt}) = ${table.blockedEndsAt})`,
      ),
      check(
        "allocations_blocked_starts_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.blockedStartsAt}) = ${table.blockedStartsAt})`,
      ),
      check("allocations_check", sql`(${table.endsAt} > ${table.startsAt})`),
      check("allocations_check1", sql`(${table.blockedEndsAt} > ${table.blockedStartsAt})`),
      check(
        "allocations_check2",
        sql`((${table.blockedStartsAt} <= ${table.startsAt}) AND (${table.blockedEndsAt} >= ${table.endsAt}))`,
      ),
      check(
        "allocations_ends_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.endsAt}) = ${table.endsAt})`,
      ),
      primaryKey({ name: "allocations_pkey", columns: [table.tenantId, table.id] }),
      check(
        "allocations_starts_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.startsAt}) = ${table.startsAt})`,
      ),
      foreignKey({
        name: "allocations_tenant_id_booking_id_fkey",
        columns: [table.tenantId, table.bookingId],
        foreignColumns: [bookings.tenantId, bookings.id],
      }).onDelete("cascade"),
      unique("allocations_tenant_id_booking_id_resource_id_key").on(
        table.tenantId,
        table.bookingId,
        table.resourceId,
      ),
      foreignKey({
        name: "allocations_tenant_id_resource_id_fkey",
        columns: [table.tenantId, table.resourceId],
        foreignColumns: [resources.tenantId, resources.id],
      }),
    ],
  );

  const attendees = schema.table(
    "attendees",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      bookingId: text("booking_id").notNull(),
      name: text("name"),
      email: text("email"),
      timeZone: text("time_zone"),
      externalId: text("external_id"),
      role: text("role").notNull().default("attendee"),
      metadata: jsonb("metadata")
        .notNull()
        .default(sql`'{}'::jsonb`),
      // Zero-based input position; reads order attendees by it.
      ordinal: integer("ordinal").notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      primaryKey({ name: "attendees_pkey", columns: [table.tenantId, table.id] }),
      foreignKey({
        name: "attendees_tenant_id_booking_id_fkey",
        columns: [table.tenantId, table.bookingId],
        foreignColumns: [bookings.tenantId, bookings.id],
      }).onDelete("cascade"),
      index("attendees_booking_idx").on(table.tenantId, table.bookingId),
    ],
  );

  const bookingEvents = schema.table(
    "booking_events",
    {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      bookingId: text("booking_id").notNull(),
      type: text("type").notNull(),
      payload: jsonb("payload").notNull(),
      occurredAt: instant("occurred_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      outboxPosition: bigint("outbox_position", { mode: "bigint" }).notNull(),
      // Per-booking order: the booking's version after the write (review round 3, DEC013).
      sequence: integer("sequence").notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      unique("booking_events_outbox_unique").on(table.tenantId, table.outboxPosition),
      check("booking_events_outbox_position_check", sql`(${table.outboxPosition} > 0)`),
      check("booking_events_sequence_check", sql`(${table.sequence} > 0)`),
      unique("booking_events_tenant_id_booking_id_sequence_key").on(
        table.tenantId,
        table.bookingId,
        table.sequence,
      ),
      check(
        "booking_events_occurred_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.occurredAt}) = ${table.occurredAt})`,
      ),
      primaryKey({ name: "booking_events_pkey", columns: [table.tenantId, table.id] }),
      index("booking_events_booking_occurred_idx").on(
        table.tenantId,
        table.bookingId,
        table.occurredAt,
      ),
    ],
  );

  const bookingEventHeads = schema.table(
    "booking_event_heads",
    {
      tenantId: text("tenant_id").notNull(),
      lastPosition: bigint("last_position", { mode: "bigint" }).notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      primaryKey({ name: "booking_event_heads_pkey", columns: [table.tenantId] }),
      check("booking_event_heads_last_position_check", sql`(${table.lastPosition} > 0)`),
    ],
  );
  const bookingWebhookCursors = schema.table(
    "booking_webhook_cursors",
    {
      tenantId: text("tenant_id").notNull(),
      consumerId: text("consumer_id").notNull(),
      position: bigint("position", { mode: "bigint" }).notNull(),
      leaseToken: text("lease_token"),
      leaseUntil: instant("lease_until"),
      retryAt: instant("retry_at"),
    },
    (table): PgTableExtraConfigValue[] => [
      primaryKey({
        name: "booking_webhook_cursors_pkey",
        columns: [table.tenantId, table.consumerId],
      }),
      check("booking_webhook_cursors_position_check", sql`(${table.position} >= 0)`),
      check(
        "booking_webhook_cursors_lease_until_check",
        sql`(date_trunc('milliseconds'::text, ${table.leaseUntil}) = ${table.leaseUntil})`,
      ),
      check(
        "booking_webhook_cursors_retry_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.retryAt}) = ${table.retryAt})`,
      ),
      check(
        "booking_webhook_cursors_lease_check",
        sql`((${table.leaseToken} IS NULL) = (${table.leaseUntil} IS NULL))`,
      ),
    ],
  );

  const idempotencyKeys = schema.table(
    "idempotency_keys",
    {
      tenantId: text("tenant_id").notNull(),
      scope: text("scope").notNull(),
      key: text("key").notNull(),
      requestHash: text("request_hash").notNull(),
      hashVersion: smallint("hash_version").notNull().default(1),
      bookingId: text("booking_id"),
      blockId: text("block_id"),
      createdAt: instant("created_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
      expiresAt: instant("expires_at").notNull(),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "idempotency_keys_created_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.createdAt}) = ${table.createdAt})`,
      ),
      check(
        "idempotency_keys_expires_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.expiresAt}) = ${table.expiresAt})`,
      ),
      check("idempotency_keys_key_check", sql`(length(${table.key}) <= 255)`),
      primaryKey({
        name: "idempotency_keys_pkey",
        columns: [table.tenantId, table.scope, table.key],
      }),
      index("idempotency_keys_expires_at_idx").on(table.tenantId, table.expiresAt),
    ],
  );

  const schemaMigrations = schema.table(
    "schema_migrations",
    {
      namespace: text("namespace").notNull().default("core"),
      version: integer("version").notNull(),
      name: text("name").notNull(),
      checksum: text("checksum").notNull(),
      appliedAt: instant("applied_at")
        .notNull()
        .default(sql`date_trunc('milliseconds', now())`),
    },
    (table): PgTableExtraConfigValue[] => [
      check(
        "schema_migrations_applied_at_check",
        sql`(date_trunc('milliseconds'::text, ${table.appliedAt}) = ${table.appliedAt})`,
      ),
      check("schema_migrations_checksum_check", sql`(${table.checksum} ~ '^[0-9a-f]{64}$'::text)`),
      primaryKey({ name: "schema_migrations_pkey", columns: [table.namespace, table.version] }),
      check("schema_migrations_version_check", sql`(${table.version} > 0)`),
    ],
  );

  return {
    resources,
    resourceBlocks,
    schedules,
    scheduleRules,
    scheduleOverrides,
    bookingTypes,
    bookingTypeAssignments,
    bookings,
    allocations,
    attendees,
    bookingEvents,
    bookingEventHeads,
    bookingWebhookCursors,
    idempotencyKeys,
    schemaMigrations,
  };
}
