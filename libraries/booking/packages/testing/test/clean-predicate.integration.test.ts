import { describe, expect, it } from "vite-plus/test";
import { TEST_DATABASE_LIKE_PATTERN, readTestDatabaseUrl, withClient } from "../src/integration.ts";

// Opt in with STACK_TEST_DATABASE_URL; this SELECT never creates or drops databases.
describe.runIf(Boolean(process.env.STACK_TEST_DATABASE_URL))("CI10 cleanup SQL predicate", () => {
  it("matches only the literal booking_test_ prefix in real PostgreSQL", async () => {
    const names = [
      "booking_test_run_pkg",
      "booking_test_",
      "booking_test_x;drop",
      "booking_test_ｘ",
      "bookingXtestXx",
      "booking_testx",
      "booking_tests",
      "BOOKING_TEST_x",
      "booking\\_test_x",
      "postgres",
    ];
    const url = readTestDatabaseUrl(process.env);

    await withClient(url, async (client) => {
      const result = await client.query<{ datname: string }>(
        `SELECT datname
         FROM unnest($2::text[]) AS databases(datname)
         WHERE datname LIKE $1 ESCAPE '\\'
         ORDER BY datname COLLATE "C"`,
        [TEST_DATABASE_LIKE_PATTERN, names],
      );

      expect(result.rows.map(({ datname }) => datname)).toEqual([
        "booking_test_",
        "booking_test_run_pkg",
        "booking_test_x;drop",
        "booking_test_ｘ",
      ]);
    });
  });
});
