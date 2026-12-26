import { readFileSync } from "node:fs";
import { is, sql } from "drizzle-orm";
import { check, integer, pgSchema, PgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vite-plus/test";
import * as schema from "../src/schema.ts";
import {
  compareSchemaProjections,
  parseSchemaSnapshot,
  projectDrizzleSchema,
  projectSnapshot,
  sqlOnlyObjects,
} from "./helpers/schema-projection.ts";

const snapshot = parseSchemaSnapshot(
  readFileSync(
    new URL("../../postgres/test/fixtures/schema-release.snapshot.txt", import.meta.url),
    "utf8",
  ),
);
const expected = projectSnapshot(snapshot);
const exportedTables = Object.values(schema).filter((value) => is(value, PgTable));

function expectParity(tables: PgTable[], schemaName = "booking") {
  expect(compareSchemaProjections(expected, projectDrizzleSchema(tables, schemaName))).toEqual([]);
}

describe("US006 / EC020 reviewed SQL schema parity (ADR-0016)", () => {
  it("compares every default table export, column and representable SQL object", () => {
    expect(exportedTables).toHaveLength(15);
    expectParity(exportedTables);
  });

  it("compares factory metadata for default and mixed-case custom schemas", () => {
    expectParity(Object.values(schema.createBookingSchema()));
    expectParity(
      Object.values(schema.createBookingSchema({ schema: "Booking_Custom" })),
      "Booking_Custom",
    );
  });

  it("enumerates SQL-only objects without approximating their definitions", () => {
    expect(Object.keys(snapshot).sort()).toEqual([
      "columns",
      "constraints",
      "extensions",
      "functions",
      "indexes",
      "tables",
      "triggers",
    ]);
    expect(snapshot.extensions?.map((row) => row.name)).toEqual(sqlOnlyObjects.extensions);
    expect(snapshot.triggers?.map((row) => row.name)).toEqual([
      "assign_event_position",
      "flush_booking_event",
    ]);
    expect(snapshot.functions?.map((row) => row.name)).toEqual(sqlOnlyObjects.functions);
    for (const section of ["constraints", "indexes"] as const) {
      for (const object of sqlOnlyObjects[section]) {
        expect(
          snapshot[section]?.filter((row) => `${row.table}.${row.name}` === object),
        ).toHaveLength(1);
      }
    }
  });

  it.each([
    ["missing column", "resources.column.name.type", undefined],
    ["wrong nullability", "bookings.column.cancelled_at.notNull", true],
    ["wrong type", "bookings.column.starts_at.type", "text"],
    ["lost resource version", "resources.column.version.type", undefined],
    ["lost schedule version", "schedules.column.version.type", undefined],
    ["lost booking-type version", "booking_types.column.version.type", undefined],
    ["wrong default", "resources.column.version.default", "2"],
    ["wrong schema", "resources.schema", "public"],
    ["lost primary key", "resources.constraint.resources_pkey", undefined],
    ["lost foreign key", "resources.constraint.resources_default_schedule_fk", undefined],
    ["lost check", "resources.constraint.resources_version_check", undefined],
    ["lost index", "booking_types.index.booking_types_slug_unique", undefined],
  ] as const)("reports %s with its exact metadata path", (_label, path, replacement) => {
    const altered = projectDrizzleSchema(exportedTables);
    if (replacement === undefined) {
      delete altered[path];
    } else {
      altered[path] = replacement;
    }

    const differences = compareSchemaProjections(expected, altered);
    expect(differences).toHaveLength(1);
    expect(differences[0]).toBe(
      `${path}: expected ${JSON.stringify(expected[path])}, received ${JSON.stringify(replacement)}`,
    );
  });

  it("detects an extra table and column", () => {
    const altered = projectDrizzleSchema(exportedTables);
    altered["invented.table"] = true;
    altered["allocations.column.range.type"] = "tstzrange";
    expect(compareSchemaProjections(expected, altered)).toEqual([
      'allocations.column.range.type: expected undefined, received "tstzrange"',
      "invented.table: expected undefined, received true",
    ]);
  });

  it("detects drift in actual Drizzle column metadata", () => {
    const alteredResources = pgSchema("booking").table("resources", {
      tenantId: text("tenant_id").notNull(),
      id: text("id").notNull(),
      name: integer("name"),
    });
    const altered = projectDrizzleSchema([alteredResources]);
    const differences = compareSchemaProjections(expected, altered);

    expect(differences).toContain(
      'resources.column.name.type: expected "text", received "integer"',
    );
    expect(differences).toContain("resources.column.name.notNull: expected true, received false");
    expect(differences).toContain(
      'resources.column.version.type: expected "integer", received undefined',
    );
  });

  it("preserves boolean grouping, literal case and quoted identifier case", () => {
    function projectCheck(expression: string) {
      const table = pgSchema("booking").table("example", { id: text("id") }, () => [
        check("example_check", sql.raw(expression)),
      ]);
      return projectDrizzleSchema([table]);
    }

    const comparisons = [
      ["(a = 1 OR b = 2) AND c = 3", "a = 1 OR (b = 2 AND c = 3)"],
      ["id = 'ACTIVE'::text", "id = 'active'::text"],
      ['"ID" = 1', '"id" = 1'],
    ];
    for (const [left, right] of comparisons) {
      expect(compareSchemaProjections(projectCheck(left!), projectCheck(right!))).toHaveLength(1);
    }
  });
});
