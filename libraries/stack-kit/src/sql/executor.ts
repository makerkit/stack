/**
 * Key of an executor's session identity: an opaque, frozen token to compare with `===`, the
 * same for native executors over one database session (connection) and different for different
 * sessions. It grants nothing. Libraries that must not interleave work on one session, such as
 * savepoints, queue on it. `fromPg`, `fromPGlite` and `fromPostgresJs` set one token per pg
 * client, PGlite database and `begin()` transaction on transaction and savepoint executors,
 * and on root executors bound to one session; a pool's root executor has none. A wrapper copies
 * it from the executor it wraps (`{ query, [sqlSession]: tx[sqlSession] }`); a hand-written
 * executor over one connection sets an object of its own, one per connection.
 * While withSerializedSavepoint reserves that session, its callback and descendants
 * share a separate token for coordinating work inside that reservation.
 *
 * The key is a string, not a symbol, so that executors and this constant from different
 * installed copies of `@makerkit/stack-kit` agree in their types as well as at runtime.
 */
export const sqlSession = "@makerkit/stack-kit/sql/session";

/**
 * Driver-neutral SQL transport that Stack Postgres adapters take. Parameters are always
 * bound, never interpolated. Build one with `fromPg`, `fromPostgresJs` or `fromPGlite`, or
 * implement it over any PostgreSQL driver.
 *
 * - A query-only executor must run each standalone statement atomically.
 * - When `params` is empty, `sql` may hold several statements separated by semicolons
 *   (migrations rely on this); the result holds the rows of the last statement.
 * - Do not pass an already-open transaction as a root executor: pass the transaction-bound
 *   executor to the library's `inTransaction(tx)` instead.
 * - The caller owns the transport and shuts it down.
 *
 * A callable `transaction` method enables joining at runtime. Accept a
 * {@link TransactionalSqlExecutor} where an API needs transactions statically.
 */
export interface SqlExecutor {
  /** Executes SQL with bound parameters and returns the rows, without driver metadata. */
  query<R>(sql: string, params: readonly unknown[]): Promise<{ rows: R[] }>;

  /**
   * Borrows one exclusive session for the callback. Resolves only after COMMIT succeeds and
   * rejects after ROLLBACK; the callback's executor uses that same session.
   *
   * - Verify the COMMIT outcome: node-postgres resolves COMMIT of an aborted transaction
   *   with a `ROLLBACK` command tag, which must reject.
   * - Handle client error events while the session is borrowed.
   * - Callers may invoke this method again after a definite deadlock (40P01) or
   *   serialization (40001) abort; each call starts a fresh transaction. Never retry
   *   connection loss, whose commit outcome is unknown.
   * - The callback's executor expires when the callback settles: await every query
   *   before returning. Application errors from the callback propagate unchanged after
   *   rollback.
   */
  transaction?<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;

  /**
   * Runs the callback inside a savepoint of this executor's open transaction. Releases it
   * when the callback resolves and rolls back to it when the callback rejects; the outer
   * transaction stays usable either way. Do not use the outer executor until the
   * savepoint settles. Transaction-bound executors from this package always provide it;
   * without it, an adapter issues SAVEPOINT statements itself. If the callback settles
   * after the transaction ended, the savepoint rejects with `TRANSACTION_CLOSED`, with the
   * callback's error as `cause` when it rejected.
   */
  savepoint?<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T>;

  /**
   * The session identity; see {@link sqlSession}. `undefined` is allowed so a wrapper can copy
   * it from an executor that has none.
   */
  readonly [sqlSession]?: object | undefined;
}

/** A {@link SqlExecutor} whose `transaction` method is required. */
export interface TransactionalSqlExecutor extends SqlExecutor {
  /** Runs the callback on one exclusive session, committing or rolling back before settling. */
  transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}
