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
    "Skipping Entitlements PostgreSQL tests: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/entitlements test:postgres",
  );
}

/** `describe` when a database is configured, otherwise `describe.skip`. */
export const describeWithDatabase = (databaseUrl ? describe : describe.skip) as typeof describe;

/** A schema name unique to this run. */
export function uniqueSchema(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
