import { BookingError } from "@makerkit/booking";
import { and, eq, getTableColumns, SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as entry from "../src/schema.ts";
import type { BookingDrizzleSchema } from "../src/schema.ts";
import { validateSchemaName } from "../src/schema/schema-name.ts";

const tableNames = {
  resources: "resources",
  resourceBlocks: "resource_blocks",
  schedules: "schedules",
  scheduleRules: "schedule_rules",
  scheduleOverrides: "schedule_overrides",
  bookingTypes: "booking_types",
  bookingTypeAssignments: "booking_type_assignments",
  bookings: "bookings",
  allocations: "allocations",
  attendees: "attendees",
  bookingEvents: "booking_events",
  bookingEventHeads: "booking_event_heads",
  bookingWebhookCursors: "booking_webhook_cursors",
  idempotencyKeys: "idempotency_keys",
  schemaMigrations: "schema_migrations",
} as const;

const dialect = new PgDialect();

describe("US002 read-only storage metadata (ADR-0016)", () => {
  it("exports exactly the supported concrete tables and the factory", () => {
    expect(Object.keys(entry).sort()).toEqual(
      [...Object.keys(tableNames), "createBookingSchema"].sort(),
    );
    const schema: BookingDrizzleSchema = entry.createBookingSchema();
    const defaultTables = { ...entry };
    expect(Object.keys(schema).sort()).toEqual(Object.keys(tableNames).sort());

    for (const [key, name] of Object.entries(tableNames)) {
      const tableKey = key as keyof BookingDrizzleSchema;
      expect(getTableConfig(defaultTables[tableKey])).toMatchObject({ name, schema: "booking" });
      expect(getTableConfig(schema[tableKey])).toMatchObject({ name, schema: "booking" });
    }
  });

  it.each(["booking", "Booking_Custom"])(
    "keeps all references in %s and scopes composite keys by tenant",
    (schemaName) => {
      const tables = entry.createBookingSchema({ schema: schemaName });

      for (const [key, table] of Object.entries(tables)) {
        const config = getTableConfig(table);
        expect(config.schema).toBe(schemaName);
        expect(config.primaryKeys).toHaveLength(1);
        const primaryKey = config.primaryKeys[0]!;
        expect(primaryKey.columns[0]?.name).toBe(
          key === "schemaMigrations" ? "namespace" : "tenant_id",
        );

        for (const foreignKey of config.foreignKeys) {
          const reference = foreignKey.reference();
          expect(reference.columns[0]?.name).toBe("tenant_id");
          expect(reference.foreignColumns[0]?.name).toBe("tenant_id");
          expect(getTableConfig(reference.foreignTable).schema).toBe(schemaName);
        }

        // Exercise each lazy metadata callback, including every check and index expression.
        for (const constraint of config.checks) {
          expect(dialect.sqlToQuery(constraint.value).sql).toContain(`"${schemaName}".`);
        }
        for (const index of config.indexes) {
          expect(index.config.columns.length).toBeGreaterThan(0);
          if (index.config.where) {
            const predicate = dialect.sqlToQuery(index.config.where).sql;
            if (index.config.name === "resources_default_schedule_idx") {
              expect(predicate).toContain('"default_schedule_id" IS NOT NULL');
            } else if (index.config.name === "booking_type_assignments_schedule_idx") {
              expect(predicate).toContain('"schedule_id" IS NOT NULL');
            } else if (index.config.name === "allocations_shared_overlap_idx") {
              expect(predicate).toContain(`"capacity_mode" = 'shared'`);
            } else if (index.config.name === "bookings_series_member_idx") {
              expect(predicate).toContain('"series_id" IS NOT NULL');
            } else if (index.config.name === "bookings_due_holds_idx") {
              expect(predicate).toContain(`"status" = 'held'`);
              expect(predicate).toContain('"hold_expires_at" IS NOT NULL');
            } else if (index.config.name === "bookings_limit_type_idx") {
              expect(predicate).toContain('"status" = ANY');
            } else {
              expect(predicate).toContain('"slug" IS NOT NULL');
            }
          }
        }
      }
    },
  );

  it("retains nullable storage columns, defaults, configuration versions and allocation uniqueness", () => {
    for (const table of [entry.resources, entry.schedules, entry.bookingTypes]) {
      expect(table.version).toMatchObject({ notNull: true, default: 1 });
      expect(table.createdAt.default).toBeInstanceOf(SQL);
      expect(dialect.sqlToQuery(table.createdAt.default as SQL).sql).toBe(
        "date_trunc('milliseconds', now())",
      );
    }
    expect(entry.resources.defaultScheduleId.notNull).toBe(false);
    expect(entry.scheduleOverrides.startMinute.notNull).toBe(false);
    expect(entry.scheduleOverrides.endMinute.notNull).toBe(false);
    expect(entry.bookingTypes.slotIntervalMinutes.notNull).toBe(false);
    expect(entry.bookings.cancelledAt.notNull).toBe(false);
    expect(entry.idempotencyKeys.bookingId.notNull).toBe(false);
    expect(entry.idempotencyKeys.blockId.notNull).toBe(false);
    expect(entry.resourceBlocks.endsAt.notNull).toBe(false);
    expect(entry.resourceBlocks.cancelledAt.notNull).toBe(false);
    expect(entry.attendees.role.default).toBe("attendee");
    expect(entry.scheduleOverrides.mode.default).toBe("replace");
    expect(entry.schemaMigrations.namespace.default).toBe("core");
    expect(entry.idempotencyKeys.hashVersion.default).toBe(1);
    expect(entry.resources.metadata.default).toBeInstanceOf(SQL);
    expect(dialect.sqlToQuery(entry.resources.metadata.default as SQL).sql).toBe("'{}'::jsonb");
    expect(
      getTableConfig(entry.allocations).uniqueConstraints[0]?.columns.map((column) => column.name),
    ).toEqual(["tenant_id", "booking_id", "resource_id"]);
    expect(Object.keys(getTableColumns(entry.allocations))).not.toContain("range");
    const dateCheck = getTableConfig(entry.scheduleOverrides).checks.find(
      (check) => check.name === "schedule_overrides_date_check",
    )!;
    expect(dialect.sqlToQuery(dateCheck.value).sql).toContain("'0001-01-01'::date");
  });

  it.each([undefined, "Booking_Custom"])(
    "compiles tenant-qualified joins for schema %s with bound values",
    (schemaName) => {
      const tables =
        schemaName === undefined
          ? entry.createBookingSchema()
          : entry.createBookingSchema({ schema: schemaName });
      const db = drizzle.mock();
      const query = db
        .select({ name: tables.resources.name, schedule: tables.schedules.name })
        .from(tables.resources)
        .leftJoin(
          tables.schedules,
          and(
            eq(tables.resources.tenantId, tables.schedules.tenantId),
            eq(tables.resources.defaultScheduleId, tables.schedules.id),
          ),
        )
        .where(eq(tables.resources.tenantId, "tenant-a"));
      const compiled = query.toSQL();
      expect(compiled.sql).toContain(`"${schemaName ?? "booking"}"."resources"`);
      expect(compiled.sql).toContain(`"${schemaName ?? "booking"}"."schedules"`);
      expect(compiled.params).toEqual(["tenant-a"]);
      expectTypeOf<Awaited<typeof query>>().toEqualTypeOf<
        { name: string; schedule: string | null }[]
      >();
    },
  );

  it("infers storage strings, numeric versions, booleans, JSON and nullable fields", () => {
    type Booking = typeof entry.bookings.$inferSelect;
    type Override = typeof entry.scheduleOverrides.$inferSelect;
    type Allocation = typeof entry.allocations.$inferSelect;
    expectTypeOf<Booking["startsAt"]>().toEqualTypeOf<string>();
    expectTypeOf<Booking["cancelledAt"]>().toEqualTypeOf<string | null>();
    expectTypeOf<Booking["version"]>().toEqualTypeOf<number>();
    expectTypeOf<Booking["metadata"]>().toEqualTypeOf<unknown>();
    expectTypeOf<Override["date"]>().toEqualTypeOf<string>();
    expectTypeOf<Override["startMinute"]>().toEqualTypeOf<number | null>();
    expectTypeOf<Allocation["blocking"]>().toEqualTypeOf<boolean>();
    expectTypeOf(
      entry.createBookingSchema({ schema: "Custom" }),
    ).toEqualTypeOf<BookingDrizzleSchema>();
  });
});

describe("EC018 dedicated schema validation matches PostgreSQL", () => {
  it.each(["Booking_Custom", "_", "a".repeat(63), "public_app", "information_schema_app"])(
    "preserves valid identifier %s",
    (schema) => {
      expect(getTableConfig(entry.createBookingSchema({ schema }).bookings).schema).toBe(schema);
    },
  );

  it("defaults an omitted identifier", () => {
    expect(validateSchemaName()).toBe("booking");
  });

  it.each([
    "",
    'a"b',
    "a;b",
    "a.b",
    "a b",
    "a\nb",
    "a\0b",
    "a-b",
    "1a",
    "é",
    "a".repeat(64),
    "x".repeat(100_000),
    "pg_catalog",
    "PG_temp",
    "public",
    "PUBLIC",
    "information_schema",
    "Information_Schema",
    null,
    1,
    {},
  ])("rejects invalid or reserved input %# with bounded details", (schema) => {
    // This cast exercises malformed JavaScript input without weakening the public signature.
    try {
      entry.createBookingSchema({ schema: schema as string });
      expect.unreachable("expected invalid_schema");
    } catch (error) {
      expect(error).toBeInstanceOf(BookingError);
      expect(error).toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_schema" },
      });
      const description = (error as BookingError).details?.value;
      expect(typeof description).toBe("string");
      if (typeof description !== "string") {
        expect.unreachable("expected a bounded string description");
      }
      expect(description.length).toBeLessThanOrEqual(64);
      if (schema === null) expect(description).toBe("null");
      if (typeof schema === "object" && schema !== null) expect(description).toBe("object");
    }
  });
});
