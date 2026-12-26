import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { withWorkflow } from "./fixtures/drizzle-kit/workflow.ts";

async function readMigrationArtifacts(directory: string) {
  const paths = await readdir(directory, { recursive: true });
  const artifacts = paths.filter((path) => path.endsWith(".sql") || path.endsWith(".json"));
  artifacts.sort();

  return Promise.all(
    artifacts.map(async (path) => ({
      path,
      contents: await readFile(join(directory, path), "utf8"),
    })),
  );
}

// ADR-0016 / DEC016: SQL migrations own booking objects; generation owns app objects.
describe("US010 safe drizzle-kit generation (EC021)", () => {
  it.each(["booking", "Booking_Custom"])(
    "keeps %s out of baseline and subsequent app generation",
    async (schema) => {
      await withWorkflow(async (workflow) => {
        await workflow.useSchema("app-v1");
        await workflow.kit("generate");
        const baseline = await workflow.sqlFiles();
        expect(baseline).toHaveLength(1);
        expect(await workflow.readSql(baseline[0]!)).toMatch(
          /^CREATE TABLE "us010_notes" \(\s*"id" text PRIMARY KEY NOT NULL\s*\);\s*$/,
        );

        await workflow.exportBooking(schema);
        const bookingSql = await workflow.readSql("0001_booking_v2.sql");
        expect(bookingSql).toContain("allocations_no_overlap");
        expect(bookingSql).toContain("resource_blocks");
        expect(bookingSql).toContain(`"${schema}"`);

        await workflow.useSchema("app-v2");
        await workflow.kit("generate");
        const files = await workflow.sqlFiles();
        const later = files.find(
          (name) => !baseline.includes(name) && name !== "0001_booking_v2.sql",
        );
        expect(files).toHaveLength(3);
        expect(later).toBeDefined();
        expect(await workflow.readSql(later!)).toMatch(
          /^ALTER TABLE "us010_notes" ADD COLUMN "label" text;\s*$/,
        );
        expect(await workflow.readSql("0001_booking_v2.sql")).toBe(bookingSql);

        const artifacts = await readMigrationArtifacts(workflow.migrations);
        await workflow.kit("generate");
        expect(await workflow.sqlFiles()).toEqual(files);
        expect(await readMigrationArtifacts(workflow.migrations)).toEqual(artifacts);
      });
    },
    60_000,
  );

  it("DC4 generates a NEW application table after booking installation metadata", async () => {
    await withWorkflow(async (workflow) => {
      await workflow.useSchema("app-v1");
      await workflow.kit("generate");
      await workflow.exportBooking("booking");
      const before = await workflow.sqlFiles();

      await workflow.useSchema("app-v3");
      await workflow.kit("generate");
      const after = await workflow.sqlFiles();
      const added = after.find((file) => !before.includes(file));
      expect(added).toBeDefined();
      expect(await workflow.readSql(added!)).toContain('CREATE TABLE "us010_labels"');
    });
  }, 60_000);

  it("demonstrates why re-exporting booking metadata is unsafe even with schemaFilter", async () => {
    await withWorkflow(async (workflow) => {
      await workflow.useSchema("unsafe");
      await workflow.kit("generate");
      const files = await workflow.sqlFiles();
      expect(files).toHaveLength(1);
      const generated = await workflow.readSql(files[0]!);
      expect(generated).toContain('CREATE TABLE "booking"."allocations"');
      expect(generated).not.toContain("allocations_no_overlap");
    });
  }, 60_000);
});
