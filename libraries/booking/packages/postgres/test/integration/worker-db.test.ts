import { describe, expect, it, inject } from "vite-plus/test";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";

describe("per-worker database", () => {
  it("is a clone of the template with btree_gist, distinct from the template", async () => {
    const url = await getWorkerDatabaseUrl(inject as never);
    expect(url).toMatch(/\/booking_test_[a-z0-9]+_postgres_\d+$/);
    expect(url).not.toBe((inject as (k: string) => string)("bookingTemplateDatabaseUrl"));
    await withClient(url, async (c) => {
      const r = await c.query("select 1 from pg_extension where extname = 'btree_gist'");
      expect(r.rows).toHaveLength(1);
    });
  });
});
