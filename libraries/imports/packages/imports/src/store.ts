import { ident, validateSchemaName } from "@makerkit/stack-kit/sql";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import type { Tables } from "./run-store.ts";

/** The default PostgreSQL schema of the import tables. */
export const defaultSchema = "imports";

/**
 * Where the engine keeps runs and receipts: a root executor and the schema that
 * `migrations` was applied to. Build it with `postgresImportsStore` from
 * `@makerkit/imports/postgres`.
 */
export interface ImportsStore {
  readonly executor: TransactionalSqlExecutor;
  /** The validated schema name. */
  readonly schema: string;
}

/** Options for `postgresImportsStore`. */
export interface PostgresImportsStoreOptions {
  /** The schema `migrations` was applied to. Defaults to `"imports"`. */
  schema?: string;
}

/**
 * Binds the import tables in `schema` to a root executor.
 *
 * @throws `StackError` `INVALID_SCHEMA` for a malformed or reserved schema name.
 */
export function postgresImportsStore(
  executor: TransactionalSqlExecutor,
  options: PostgresImportsStoreOptions = {},
): ImportsStore {
  return { executor, schema: validateSchemaName(options.schema, defaultSchema) };
}

export function tablesOf(store: ImportsStore): Tables {
  const schema = validateSchemaName(store.schema, defaultSchema);
  return { schema, runs: ident(schema, "runs").text, rows: ident(schema, "rows").text };
}
