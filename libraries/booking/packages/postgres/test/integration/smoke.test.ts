import { describe, expect, it, inject } from "vite-plus/test";
import { withClient } from "@makerkit/booking-testing/integration";

describe("integration database", () => {
  const url = (inject as (key: string) => string | undefined)("bookingTemplateDatabaseUrl");

  it("is provided by globalSetup", () => {
    expect(url).toMatch(/\/booking_test_/);
  });

  it("answers select 1 and has btree_gist", async () => {
    await withClient(url!, async (client) => {
      const one = await client.query("select 1 as one");
      expect(one.rows[0].one).toBe(1);
      const ext = await client.query(
        "select extname from pg_extension where extname = 'btree_gist'",
      );
      expect(ext.rows).toHaveLength(1);
    });
  });
});
