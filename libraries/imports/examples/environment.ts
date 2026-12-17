import { test } from "node:test";

/** The one variable integration suites read (docs/conventions.md §9). */
export const databaseUrl = process.env.STACK_TEST_DATABASE_URL;

if (!databaseUrl) {
  if (process.env.CI) {
    throw new Error(
      "STACK_TEST_DATABASE_URL must point at a disposable PostgreSQL database in CI.",
    );
  }
  console.warn(
    "Skipping PostgreSQL integration tests: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/imports-workspace test:postgres",
  );
}

/** `test` when a database is configured, otherwise `test.skip`. */
export const databaseTest = databaseUrl ? test : test.skip;
