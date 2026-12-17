import type { SqlExecutor } from "@makerkit/stack-kit/sql";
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
    "Skipping Usage Metering PostgreSQL tests: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/usage-metering test:postgres",
  );
}

/** `describe` when a database is configured, otherwise `describe.skip`. */
export const describeWithDatabase = (databaseUrl ? describe : describe.skip) as typeof describe;

const run = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
let counter = 0;

/** Tracks the uniquely named schemas a suite creates and drops them afterwards. */
export class SchemaJanitor {
  readonly #schemas = new Set<string>();

  name(prefix: string): string {
    counter += 1;
    const schema = `${prefix}_${run}_${counter}`;
    this.#schemas.add(schema);
    return schema;
  }

  async drop(executor: SqlExecutor): Promise<void> {
    for (const schema of this.#schemas) {
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
    }
    this.#schemas.clear();
  }
}

/** A promise with its resolve function, for deterministic barriers between transactions. */
export function barrier(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = () => resolve();
  });
  return { promise, open };
}

/** Resolves once the session named `applicationName` waits on a lock. */
export async function waitUntilBlocked(
  observer: SqlExecutor,
  applicationName: string,
  settled: () => boolean,
): Promise<void> {
  // Deterministic barrier: poll PostgreSQL until the session reports a lock wait. A test
  // timeout only flags a stall; it proves nothing.
  for (;;) {
    if (settled()) throw new Error(`${applicationName} finished instead of waiting on a lock`);
    const { rows } = await observer.query<{ waiting: boolean }>(
      `SELECT true AS waiting FROM pg_catalog.pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export { describeSchema, upgradeSql } from "../fixtures/upgrade.ts";
