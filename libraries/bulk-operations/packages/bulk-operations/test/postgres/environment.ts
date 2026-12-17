import { describe } from "vite-plus/test";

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
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter makerkit-bulk-operations test:postgres",
  );
}

/** `describe` when a database is configured, otherwise `describe.skip`. */
export const describeWithDatabase = databaseUrl ? describe : describe.skip;

const run = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
let counter = 0;

/** A schema name unique to this test run. */
export function uniqueSchema(prefix = "bulk_operations"): string {
  counter += 1;
  return `${prefix}_${run}_${counter}`;
}
