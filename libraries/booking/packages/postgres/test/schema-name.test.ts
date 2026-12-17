import { readFile } from "node:fs/promises";
import { BookingError } from "@makerkit/booking";
import { describe, expect, it } from "vite-plus/test";
import { migrationSource } from "../src/internal/migration-source.ts";
import { renderMigration } from "./helpers/render-migration.ts";
import { quoteSchemaName, validateSchemaName } from "../src/internal/schema-name.ts";

describe("schema names and canonical migration rendering", () => {
  it("defaults to booking and preserves valid custom identifiers", () => {
    expect(validateSchemaName()).toBe("booking");
    expect(quoteSchemaName()).toBe('"booking"');
    for (const value of [
      "Booking_Custom",
      "_",
      "a".repeat(63),
      "public_app",
      "information_schema_app",
    ]) {
      expect(validateSchemaName(value)).toBe(value);
      expect(quoteSchemaName(value)).toBe(`"${value}"`);
    }
    expect(renderMigration()).toContain('CREATE TABLE "booking".resources');
    const sql = renderMigration(migrationSource, "Booking_Custom");
    expect(sql).toContain('CREATE TABLE "Booking_Custom".resources');
    expect(sql).not.toContain('"booking".');
    expect(sql).not.toContain("__BOOKING_SCHEMA__");
    expect(sql).toContain("extension_schema, extension_schema");
    expect(sql).toContain("SET LOCAL search_path = pg_catalog, pg_temp;");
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
  ])("rejects adversarial or reserved input %#", (value) => {
    try {
      validateSchemaName(value);
      expect.unreachable("expected invalid_schema");
    } catch (error) {
      expect(error).toBeInstanceOf(BookingError);
      expect(error).toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_schema" },
      });
      const description = (error as BookingError).details?.value;
      expect(typeof description).toBe("string");
      if (typeof description === "string") expect(description.length).toBeLessThanOrEqual(64);
    }
  });

  it("rejects invalid names before rendering any source", () => {
    expect(() => renderMigration(migrationSource, "public")).toThrow(BookingError);
  });

  it("bundles exactly the canonical LF source including its final newline", async () => {
    const source = await readFile(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
    expect(migrationSource).toBe(source);
    expect(source).not.toContain("\r");
    expect(source.endsWith("\n")).toBe(true);
    expect(source.match(/CREATE TABLE /g)).toHaveLength(15);
    expect(source).toContain("SECURITY INVOKER");
    expect(source).not.toMatch(/^\s*(?:CREATE POLICY|GRANT )/im);
  });
});
