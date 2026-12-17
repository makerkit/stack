import { describe, expect, it } from "vite-plus/test";
import { migrationSource } from "../src/internal/migration-source.ts";
import { migrationSql } from "./helpers/session.ts";
import { renderMigration } from "./helpers/render-migration.ts";

describe("transaction-compatible SQL export", () => {
  it("renders deterministic SQL with the canonical body for the default and custom schemas", async () => {
    const defaultOutput = await migrationSql();
    const customOutput = await migrationSql("MixedCase");
    expect(await migrationSql()).toBe(defaultOutput);
    expect(defaultOutput).not.toMatch(/(?:^|\n)\s*(?:BEGIN|COMMIT|ROLLBACK)\s*;/);
    expect(defaultOutput).not.toContain("__BOOKING_SCHEMA__");
    expect(defaultOutput).toContain("pg_advisory_xact_lock");
    expect(defaultOutput).toContain(renderMigration(migrationSource));
    expect(customOutput).toContain('INSERT INTO "MixedCase".schema_migrations');
    expect(customOutput).toContain(renderMigration(migrationSource, "MixedCase"));
    expect(customOutput).not.toContain('"booking".');
    expect(defaultOutput.indexOf("CASE entry.version")).toBeLessThan(
      defaultOutput.indexOf("CREATE TABLE"),
    );
  });

  it.each(["public", "pg_catalog", "information_schema", "a.b", "a';DROP", "x".repeat(64)])(
    "rejects invalid schema %s before generation",
    async (schema) => {
      await expect(migrationSql(schema)).rejects.toMatchObject({ code: "INVALID_SCHEMA" });
    },
  );
});
