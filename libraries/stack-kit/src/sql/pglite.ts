import type { PGliteInterface, Transaction } from "@electric-sql/pglite";
import { sqlSession } from "./executor.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "./index.ts";
import { rolledBack, scopedExecutor, sessionToken } from "./scoped.ts";

async function run(
  database: Pick<PGliteInterface, "query" | "exec"> | Transaction,
  text: string,
  params: readonly unknown[],
): Promise<unknown[]> {
  // PGlite's query() takes exactly one statement; exec() runs several (simple protocol).
  if (params.length === 0) {
    const results = await database.exec(text);
    return results.at(-1)?.rows ?? [];
  }
  return (await database.query(text, [...params])).rows;
}

/**
 * Adapts a PGlite database to {@link TransactionalSqlExecutor}. The caller owns the
 * database and closes it.
 *
 * PGlite is one in-process session, so transactions run one at a time and root queries
 * wait while one is open: inside a transaction use only the callback's executor.
 * Transaction-bound executors provide `savepoint`, and reject with `TRANSACTION_CLOSED`
 * once their callback settles. A transaction left aborted by a swallowed error rejects
 * with `TRANSACTION_ROLLED_BACK`.
 *
 * @example
 * ```ts
 * import { PGlite } from "@electric-sql/pglite";
 * const executor = fromPGlite(new PGlite());
 * ```
 */
export function fromPGlite(database: PGliteInterface): TransactionalSqlExecutor {
  // The database is one session: every executor over it shares its token.
  const session = sessionToken(database);
  return {
    [sqlSession]: session,
    async query<R>(text: string, params: readonly unknown[]) {
      return { rows: (await run(database, text, params)) as R[] };
    },
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return database.transaction(async (transaction) => {
        const scope = scopedExecutor((text, params) => run(transaction, text, params), session);
        try {
          const value = await fn(scope.executor);
          scope.close();
          // PGlite rejects COMMIT of an aborted transaction with an untyped error; probing
          // first lets the rejection carry a stable code.
          try {
            await transaction.query("SELECT 1");
          } catch (error) {
            throw rolledBack(error);
          }
          return value;
        } finally {
          scope.close();
        }
      });
    },
  };
}
