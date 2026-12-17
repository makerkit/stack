import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { FormsError } from "@makerkit/forms";
import { createPostgresStore } from "@makerkit/forms-postgres";
import type { PostgresFormsStore, PostgresFormsStoreOptions } from "@makerkit/forms-postgres";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

/** The part of a Drizzle PostgreSQL transaction Forms uses. */
export interface DrizzleTransaction {
  rollback(): never;
  /** Drizzle implements nested transactions through the driver's savepoints. */
  transaction?<R>(work: (inner: this) => Promise<R>): Promise<R>;
  execute(statement: SQL): PromiseLike<unknown>;
}

/** The part of a Drizzle PostgreSQL database Forms uses. */
export interface DrizzleDatabase<Tx extends DrizzleTransaction> {
  transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
}

function rowsOf(result: unknown): unknown[] {
  if (Array.isArray(result)) return result;
  if (
    typeof result === "object" &&
    result !== null &&
    "rows" in result &&
    Array.isArray(result.rows)
  ) {
    return result.rows;
  }
  throw new FormsError(
    "UNSUPPORTED_STORE_FEATURE",
    "The Drizzle driver does not expose PostgreSQL result rows.",
  );
}

const placeholder = /\$(\d+)/g;

/**
 * Rebuilds `$1…$n` SQL as a Drizzle statement, binding each value where its placeholder
 * was. Drizzle renumbers the parameters in the same order. Forms only sends statements
 * whose placeholders appear once each and in order; anything else is refused rather than
 * guessed at.
 */
function drizzleStatement(text: string, params: readonly unknown[]): SQL {
  if (params.length === 0) return sql.raw(text);

  const chunks: SQL[] = [];
  let position = 0;
  let expected = 1;
  for (const match of text.matchAll(placeholder)) {
    if (Number(match[1]) !== expected) {
      throw new FormsError("INVALID_REQUEST", "SQL placeholders must be numbered in order.");
    }
    chunks.push(sql.raw(text.slice(position, match.index)));
    chunks.push(sql`${params[expected - 1]}`);
    position = match.index + match[0].length;
    expected += 1;
  }
  if (expected !== params.length + 1) {
    throw new FormsError("INVALID_REQUEST", "SQL placeholders do not match the parameters.");
  }
  chunks.push(sql.raw(text.slice(position)));
  return sql.join(chunks);
}

/** Runs Forms statements on a Drizzle transaction. */
function transactionExecutor(tx: DrizzleTransaction): SqlExecutor {
  if (typeof tx.rollback !== "function") {
    throw new FormsError("INVALID_REQUEST", "Forms requires a Drizzle transaction.", [], {
      details: { path: "tx", reason: "not_a_transaction" },
    });
  }
  return {
    async query<R>(text: string, params: readonly unknown[]) {
      const result = await tx.execute(drizzleStatement(text, params));
      return { rows: rowsOf(result) as R[] };
    },
  };
}

/**
 * The Forms store over an application's Drizzle PostgreSQL database. `inTransaction(tx)`
 * accepts the native Drizzle transaction, and acceptance policies receive it as `tx`.
 *
 * @example
 * ```ts
 * const store = drizzleFormsStore(db, { tenantIdType: "uuid" });
 * ```
 */
export function drizzleFormsStore<Tx extends DrizzleTransaction>(
  database: DrizzleDatabase<Tx>,
  options: PostgresFormsStoreOptions,
): PostgresFormsStore<Tx> {
  return createPostgresStore<Tx>(
    {
      transaction: (work) => database.transaction(work),
      executor: transactionExecutor,
      savepoint: (tx) => tx.transaction?.bind(tx),
    },
    options,
  );
}
