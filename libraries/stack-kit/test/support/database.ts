import type { TransactionalSqlExecutor } from "../../src/sql/index.ts";

/** A connected database for one suite; the suite drops the schemas it created. */
export interface OpenDatabase {
  readonly executor: TransactionalSqlExecutor;
  close(): Promise<void>;
}

/** Opens a fresh connection (pool, client or in-process database) for a suite. */
export type OpenDatabaseFn = () => Promise<OpenDatabase>;

const run = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
let counter = 0;

/** A schema name unique to this test run, optionally with mixed case. */
export function uniqueSchema(prefix = "kit"): string {
  counter += 1;
  return `${prefix}_${run}_${counter}`;
}

/** Tracks schemas a suite creates and drops them afterwards. */
export class SchemaJanitor {
  readonly #schemas = new Set<string>();

  name(prefix?: string): string {
    const schema = uniqueSchema(prefix);
    this.#schemas.add(schema);
    return schema;
  }

  async drop(executor: TransactionalSqlExecutor): Promise<void> {
    for (const schema of this.#schemas) {
      await executor.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`, []);
    }
    this.#schemas.clear();
  }
}

/** A promise with its resolve function, for deterministic barriers between tasks. */
export function barrier(): { promise: Promise<void>; open: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { promise, open: () => resolve() };
}
