import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportDrizzleKit } from "../src/cli/export-drizzle-kit.ts";
import { describe, expect, it } from "vite-plus/test";
import { renderMigration } from "./helpers/render-migration.ts";

describe("canonical migration source", () => {
  it("DEC008: canonical DDL starts with one local guard and confines operator lookup", async () => {
    const source = await readFile(new URL("../migrations/0001_init.sql", import.meta.url), "utf8");
    const statements = source.replace(/^--.*$/gm, "").trimStart();

    // The caller's search_path is saved first and restored last (sql() runs inside
    // the caller's transaction), with exactly one local guard in between.
    expect(statements).toMatch(
      /^SELECT set_config\('booking\.saved_search_path', current_setting\('search_path'\), true\);\nSET LOCAL search_path = pg_catalog, pg_temp;/,
    );
    expect(source.match(/SET LOCAL search_path/g)).toHaveLength(1);
    expect(source.trimEnd()).toMatch(
      /SELECT set_config\('search_path', current_setting\('booking\.saved_search_path'\), true\);$/,
    );
    expect(source).not.toMatch(/OPERATOR\(/);
    expect(source).toContain("SET search_path = pg_catalog, pg_temp");
    expect(source).toContain("CHECK (length(key) <= 255)");
    expect(source).toContain("DEFAULT date_trunc('milliseconds', now())");
    expect(source).toContain("CHECK (date >= date '0001-01-01')");
  });

  it("DEC008: drizzle-kit export preserves canonical DDL inside the guarded script", async () => {
    const directory = await mkdtemp(join(await realpath(tmpdir()), "booking-dec008-"));
    try {
      const { paths } = await exportDrizzleKit({ directory });
      const exported = await readFile(paths[0]!, "utf8");

      // The canonical body runs unchanged inside the kit's guarded script.
      expect(exported).toContain(renderMigration());
      expect(exported).toContain("SET LOCAL search_path = pg_catalog, pg_temp;");
      expect(exported).toContain("CHECK (length(key) <= 255)");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
