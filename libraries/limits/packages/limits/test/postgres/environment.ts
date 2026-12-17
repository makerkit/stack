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
    "Skipping Limits PostgreSQL tests: set STACK_TEST_DATABASE_URL, for example " +
      "STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/limits-workspace test:postgres",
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

export { describeSchema, upgradeSql } from "../fixtures/upgrade.ts";
