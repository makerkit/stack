import type { Sql, TransactionSql } from "postgres";
import { sqlSession } from "./executor.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "./index.ts";
import { closedError, sessionToken } from "./scoped.ts";
import type { ScopedExecutor } from "./scoped.ts";

type UnsafeParameters = Parameters<Sql["unsafe"]>[1];

/** Custom type parsers a postgres.js client was created with. */
type Types = Record<string, unknown>;

async function run<R, T extends Types>(
  database: Pick<Sql<T>, "unsafe">,
  text: string,
  params: readonly unknown[],
): Promise<{ rows: R[] }> {
  // `unsafe` takes compiled SQL text; the values still travel separately as bound
  // parameters. With no parameters postgres.js uses the simple protocol, which accepts
  // several statements.
  const result: readonly unknown[] & { command?: unknown } = await database.unsafe(text, [
    ...params,
  ] as UnsafeParameters);
  // A multi-statement result is a plain array of per-statement row lists, without a
  // command tag; keep the last statement's rows.
  const statements = typeof result.command === "string" ? [result] : result;
  const last = statements.at(-1);
  return { rows: Array.isArray(last) ? (Array.from(last) as R[]) : [] };
}

/**
 * A transaction-bound executor. postgres.js aborts the whole transaction after any failed
 * query unless it ran inside its own `savepoint()`, so `savepoint` delegates to it. A
 * savepoint's executor is open only while its callback runs and its parent is open.
 */
function transactionExecutor<T extends Types>(
  transaction: TransactionSql<T>,
  session: object,
  parentOpen: () => boolean = () => true,
): ScopedExecutor {
  let closed = false;
  const isOpen = () => !closed && parentOpen();
  const executor: SqlExecutor = {
    [sqlSession]: session,
    query<R>(text: string, params: readonly unknown[]) {
      if (!isOpen()) return Promise.reject(closedError());
      return run<R, T>(transaction, text, params);
    },
    async savepoint<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T> {
      if (!isOpen()) throw closedError();
      let abandoned: { readonly error: unknown } | undefined;
      // Wrap the value so postgres.js does not unwrap an array result.
      const wrapped = await transaction
        .savepoint(async (savepoint) => {
          const inner = transactionExecutor(savepoint, session, isOpen);
          try {
            return { value: await fn(inner.executor) };
          } catch (error) {
            // postgres.js answers a rejection with ROLLBACK TO SAVEPOINT on the connection,
            // even after the transaction ended and the connection went back to the pool.
            // Resolving sends nothing, since postgres.js never releases savepoints.
            if (!isOpen()) {
              abandoned = { error };
              return undefined;
            }
            throw error;
          } finally {
            inner.close();
          }
        })
        .catch((error: unknown) => {
          // When a query inside the savepoint failed, postgres.js rejects even a resolved
          // late callback, with its own UNSAFE_TRANSACTION once it finds the transaction
          // gone. Report that in this package's terms, like the other adapters: the cause is
          // the callback's error when it rejected, and there is none when it resolved.
          if (isOpen()) throw error;
          throw abandoned === undefined ? closedError() : closedError(abandoned.error);
        });
      if (abandoned !== undefined) throw closedError(abandoned.error);
      // Like a failed RELEASE: the savepoint did not settle inside its transaction.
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

/**
 * Adapts a postgres.js client to {@link TransactionalSqlExecutor}. The caller owns the
 * client and closes it with `end()`. Construct it with `prepare: false` behind a
 * transaction pooler such as PgBouncer.
 *
 * Transactions use `begin()`, which pins one connection and settles only after COMMIT or
 * ROLLBACK. Transaction-bound executors provide `savepoint` through postgres.js's own
 * `savepoint()`, and reject with `TRANSACTION_CLOSED` once their callback settles.
 *
 * @example
 * ```ts
 * import postgres from "postgres";
 * const executor = fromPostgresJs(postgres(process.env.DATABASE_URL!));
 * ```
 */
export function fromPostgresJs<T extends Types>(sql: Sql<T>): TransactionalSqlExecutor {
  return {
    query<R>(text: string, params: readonly unknown[]) {
      return run<R, T>(sql, text, params);
    },
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      // Wrap the value so postgres.js does not unwrap an array result.
      const wrapped = await sql.begin(async (transaction) => {
        // begin() pins one connection for the transaction: its savepoints share its token.
        const scope = transactionExecutor(transaction, sessionToken(transaction));
        try {
          return { value: await fn(scope.executor) };
        } finally {
          scope.close();
        }
      });
      return wrapped.value;
    },
  };
}
