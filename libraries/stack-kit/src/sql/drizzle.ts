import { entityKind, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { sqlSession } from "./executor.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "./index.ts";
import { invalidInput } from "./invalid-input.ts";
import { closedError, rolledBack, scopedExecutor, sessionToken } from "./scoped.ts";
import type { ScopedExecutor } from "./scoped.ts";

// Structural types keep this entry free of Drizzle's own types. Drizzle's `SQL` class has
// private members, so a signature naming it would only accept the copy of drizzle-orm this
// package resolved, and an application can load another.

/** The part of a Drizzle PostgreSQL database or transaction that runs SQL. */
export interface DrizzleExecutable {
  /** Takes a Drizzle `SQL` statement; typed `never` so any drizzle-orm copy's method fits. */
  execute(query: never): PromiseLike<unknown>;
}

/** Runs a statement built with this package's `sql` on the application's Drizzle object. */
function execute(database: DrizzleExecutable, statement: SQL): PromiseLike<unknown> {
  return (database.execute as (query: SQL) => PromiseLike<unknown>).call(database, statement);
}

/** A Drizzle PostgreSQL transaction, such as the `tx` a `db.transaction` callback receives. */
export interface DrizzleTransaction extends DrizzleExecutable {
  rollback(): never;
  /** Drizzle's nested transaction, a savepoint. */
  transaction<T>(fn: (tx: DrizzleTransaction) => Promise<T>): Promise<T>;
}

/** A Drizzle PostgreSQL database, such as the result of `drizzle()` from `drizzle-orm/node-postgres`. */
export interface DrizzleDatabase extends DrizzleExecutable {
  transaction<T>(fn: (tx: DrizzleTransaction) => Promise<T>): Promise<T>;
}

/**
 * Rebuilds `$1…$n` SQL as a Drizzle statement. Drizzle numbers parameters itself, in the
 * order they appear, so each placeholder occurrence binds its value again. `$n` inside
 * string literals, quoted identifiers, dollar quotes and comments is text, not a
 * placeholder. Like the drivers themselves, a placeholder past the last parameter or a
 * parameter no placeholder uses is refused.
 */
function statementOf(text: string, params: readonly unknown[]): SQL {
  // Without parameters the text goes as is, so drivers can send several statements.
  if (params.length === 0) return sql.raw(text);

  const chunks: SQL[] = [];
  const used = new Set<number>();
  let literalStart = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === "'") {
      index = endOfQuoted(text, index, "'", isEscapeString(text, index));
    } else if (char === '"') {
      index = endOfQuoted(text, index, '"', false);
    } else if (char === "-" && next === "-") {
      const newline = text.indexOf("\n", index);
      index = newline === -1 ? text.length : newline + 1;
    } else if (char === "/" && next === "*") {
      index = endOfBlockComment(text, index);
    } else if (char === "$" && !continuesIdentifier(text, index)) {
      const placeholder = /^\$(\d+)/.exec(text.slice(index));
      if (placeholder) {
        const number = Number(placeholder[1]);
        if (number < 1 || number > params.length) {
          throw invalidInput("params", "placeholder_out_of_range");
        }
        used.add(number);
        chunks.push(sql.raw(text.slice(literalStart, index)));
        // sql.param binds one value even when it is an array; sql`${array}` would expand it.
        chunks.push(sql`${sql.param(params[number - 1])}`);
        index += placeholder[0].length;
        literalStart = index;
      } else {
        index = endOfDollarQuote(text, index);
      }
    } else {
      index += 1;
    }
  }
  if (used.size !== params.length) throw invalidInput("params", "unused_parameter");
  chunks.push(sql.raw(text.slice(literalStart)));
  return sql.join(chunks);
}

/** `$` directly after an identifier character belongs to that identifier, as in `a$1`. */
function continuesIdentifier(text: string, index: number): boolean {
  return index > 0 && /[\p{L}\p{N}_$]/u.test(text[index - 1]!);
}

/** An `E'…'` string, where a backslash escapes the next character. */
function isEscapeString(text: string, quote: number): boolean {
  const prefix = text[quote - 1];
  return (prefix === "E" || prefix === "e") && !continuesIdentifier(text, quote - 1);
}

/** The index after a quoted literal or identifier; a doubled quote stays inside it. */
function endOfQuoted(text: string, start: number, quote: string, backslashEscapes: boolean) {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (backslashEscapes && char === "\\") index += 2;
    else if (char === quote && text[index + 1] === quote) index += 2;
    else if (char === quote) return index + 1;
    else index += 1;
  }
  return text.length;
}

/** The index after a block comment, which may nest. */
function endOfBlockComment(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    if (text.startsWith("/*", index)) {
      depth += 1;
      index += 2;
    } else if (text.startsWith("*/", index)) {
      depth -= 1;
      index += 2;
      if (depth === 0) return index;
    } else {
      index += 1;
    }
  }
  return text.length;
}

/** The index after a `$tag$…$tag$` string, or after a lone `$` that starts none. */
function endOfDollarQuote(text: string, start: number): number {
  const opening = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(text.slice(start));
  if (!opening) return start + 1;
  const closing = text.indexOf(opening[0], start + opening[0].length);
  return closing === -1 ? text.length : closing + opening[0].length;
}

function rowsOf(result: unknown): unknown[] {
  // postgres.js resolves a row list carrying its command tag; several statements resolve
  // as a plain array of those. node-postgres resolves a result (an array of them for
  // several statements), and PGlite a result.
  if (Array.isArray(result) && typeof (result as { command?: unknown }).command === "string") {
    return Array.from(result);
  }
  const last: unknown = Array.isArray(result) ? result.at(-1) : result;
  if (Array.isArray(last)) return Array.from(last);
  if (
    typeof last === "object" &&
    last !== null &&
    Array.isArray((last as { rows?: unknown }).rows)
  ) {
    return (last as { rows: unknown[] }).rows;
  }
  return [];
}

/**
 * Drizzle wraps a driver error in a `DrizzleQueryError` whose message holds the query and its
 * parameter values. Stack code branches on the driver error's SQLSTATE `code`, and error
 * messages must not carry raw input, so the driver error is rethrown instead. The check is
 * structural because an application may load more than one copy of drizzle-orm.
 */
function driverErrorOf(error: unknown): unknown {
  if (
    error instanceof Error &&
    typeof (error as { query?: unknown }).query === "string" &&
    Array.isArray((error as { params?: unknown }).params) &&
    error.cause !== undefined
  ) {
    return error.cause;
  }
  return error;
}

async function run(
  database: DrizzleExecutable,
  text: string,
  params: readonly unknown[],
  pglite?: BatchClient,
): Promise<unknown[]> {
  if (pglite && params.length === 0) return rowsOf(await pglite.exec(text));
  const statement = statementOf(text, params);
  try {
    return rowsOf(await execute(database, statement));
  } catch (error) {
    throw driverErrorOf(error);
  }
}

/**
 * postgres.js aborts a whole transaction after any failed query unless the query ran
 * inside its own `savepoint()`, so its Drizzle transactions use Drizzle's nested
 * transaction, which calls it. Other drivers get plain SAVEPOINT statements, each refused
 * once the transaction settled, so a late savepoint never reaches a released connection.
 */
function usesDriverSavepoints(tx: DrizzleTransaction): boolean {
  return kindOf(tx) === "PostgresJsTransaction";
}

/** A transaction-bound executor over postgres.js savepoints; see the postgres.js adapter. */
function driverSavepointExecutor(
  tx: DrizzleTransaction,
  session: object,
  parentOpen: () => boolean = () => true,
): ScopedExecutor {
  let closed = false;
  const isOpen = () => !closed && parentOpen();
  const executor: SqlExecutor = {
    [sqlSession]: session,
    async query<R>(text: string, params: readonly unknown[]) {
      if (!isOpen()) throw closedError();
      return { rows: (await run(tx, text, params)) as R[] };
    },
    async savepoint<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T> {
      if (!isOpen()) throw closedError();
      let abandoned: { readonly error: unknown } | undefined;
      const wrapped = await tx
        .transaction(async (inner) => {
          const scope = driverSavepointExecutor(inner, session, isOpen);
          try {
            return { value: await fn(scope.executor) };
          } catch (error) {
            // postgres.js answers a rejection with ROLLBACK TO SAVEPOINT on the connection,
            // even after the transaction ended. Resolving sends nothing.
            if (!isOpen()) {
              abandoned = { error };
              return undefined;
            }
            throw error;
          } finally {
            scope.close();
          }
        })
        .catch((error: unknown) => {
          if (isOpen()) throw error;
          throw abandoned === undefined ? closedError() : closedError(abandoned.error);
        });
      if (abandoned !== undefined) throw closedError(abandoned.error);
      if (wrapped === undefined || !isOpen()) throw closedError();
      return wrapped.value;
    },
  };
  return {
    executor,
    close() {
      closed = true;
    },
  };
}

function transactionScope(tx: DrizzleTransaction): ScopedExecutor {
  const pglite = batchClient(tx);
  const session = sessionToken(pglite ?? tx);
  if (usesDriverSavepoints(tx)) return driverSavepointExecutor(tx, session);
  return scopedExecutor((text, params) => run(tx, text, params, pglite), session);
}

/** The Drizzle entity kind of a database or transaction, such as `"NodePgTransaction"`. */
function kindOf(source: object): unknown {
  return (source.constructor as { [entityKind]?: unknown } | undefined)?.[entityKind];
}

interface BatchClient {
  exec(text: string): Promise<unknown>;
}

// Drizzle prepares one statement at a time. PGlite's simple protocol accepts a whole
// script. Inside a transaction only the session's client can execute it on that transaction.
function batchClient(source: DrizzleExecutable): BatchClient | undefined {
  const kind = kindOf(source);
  if (kind !== "PgliteDatabase" && kind !== "PgliteTransaction") return undefined;
  const driver = source as { $client?: BatchClient; session?: { client?: BatchClient } };
  const client = kind === "PgliteDatabase" ? driver.$client : driver.session?.client;
  if (typeof client?.exec !== "function") throw invalidInput("database", "unsupported_driver");
  return client;
}

function isTransaction(source: DrizzleDatabase | DrizzleTransaction): source is DrizzleTransaction {
  return typeof (source as Partial<DrizzleTransaction>).rollback === "function";
}

/**
 * Adapts Drizzle ORM's PostgreSQL drivers to {@link SqlExecutor}, so a Stack library can
 * run in the same transaction as the application's Drizzle code. The caller owns the
 * database and its connections.
 *
 * - Pass the `tx` of an open Drizzle transaction to get an executor bound to it, for a
 *   library's `inTransaction(tx)`. Drizzle commits or rolls it back; use the executor
 *   only inside that transaction's callback.
 * - Pass a Drizzle database to get a {@link TransactionalSqlExecutor} whose transactions
 *   run through `db.transaction`. An aborted transaction whose error was swallowed rejects
 *   with `TRANSACTION_ROLLED_BACK` instead of reporting success.
 *
 * Savepoints use SAVEPOINT statements, or postgres.js's own savepoints under Drizzle's
 * postgres.js driver, and reject with `TRANSACTION_CLOSED` once their transaction settles.
 *
 * Statements use `$1…$n` placeholders as everywhere in Stack. Drizzle binds each
 * occurrence separately, so PostgreSQL infers each occurrence's type from its own context:
 * cast a reused placeholder that has no context, as in `$1::text IS NULL`. Without
 * parameters the text goes as is, so it may hold several statements.
 *
 * Supports Drizzle's node-postgres, postgres.js and PGlite drivers. PGlite runs
 * parameterless SQL through its database or transaction client's simple protocol.
 *
 * @example
 * ```ts
 * await db.transaction(async (tx) => {
 *   await approvals.forTenant(tenantId).inTransaction(fromDrizzle(tx)).request(input);
 * });
 * ```
 */
export function fromDrizzle(tx: DrizzleTransaction): SqlExecutor;
export function fromDrizzle(database: DrizzleDatabase): TransactionalSqlExecutor;
export function fromDrizzle(
  source: DrizzleDatabase | DrizzleTransaction,
): SqlExecutor | TransactionalSqlExecutor {
  if (isTransaction(source)) return transactionScope(source).executor;
  const database = source;
  const pglite = batchClient(database);
  return {
    ...(pglite && { [sqlSession]: sessionToken(pglite) }),
    async query<R>(text: string, params: readonly unknown[]) {
      return { rows: (await run(database, text, params, pglite)) as R[] };
    },
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const wrapped = await database.transaction(async (tx) => {
        const scope = transactionScope(tx);
        try {
          const value = await fn(scope.executor);
          scope.close();
          // Drizzle resolves COMMIT of an aborted transaction under node-postgres, where
          // PostgreSQL answers it with ROLLBACK. Probing first gives the rejection a stable
          // code. postgres.js rejects such a transaction itself.
          if (!usesDriverSavepoints(tx)) {
            try {
              await execute(tx, sql.raw("SELECT 1"));
            } catch (error) {
              throw rolledBack(error);
            }
          }
          return { value };
        } finally {
          scope.close();
        }
      });
      return wrapped.value;
    },
  };
}
