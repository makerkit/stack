import { StackError } from "../index.ts";
import { sqlSession } from "./executor.ts";
import type { SqlExecutor } from "./executor.ts";

/** Runs one statement on a borrowed session and returns its rows. */
export type RunQuery = (sql: string, params: readonly unknown[]) => Promise<unknown[]>;

// One opaque token per driver session object. The token, not the driver object, is the
// executor's identity: a driver object would hand anyone holding an executor the raw
// connection, usable after the transaction ended and serialized by JSON.stringify.
const sessionTokens = new WeakMap<object, object>();

/** Internal: the frozen identity token of a driver session object (client, database, …). */
export function sessionToken(driver: object): object {
  let token = sessionTokens.get(driver);
  if (!token) {
    token = Object.freeze({});
    sessionTokens.set(driver, token);
  }
  return token;
}

/** A transaction-bound executor that refuses use once its transaction or savepoint settles. */
export interface ScopedExecutor {
  readonly executor: SqlExecutor;
  close(): void;
}

/** Internal: the error for using a transaction-bound executor after it settled. */
export function closedError(cause?: unknown): StackError<"TRANSACTION_CLOSED"> {
  return new StackError(
    "TRANSACTION_CLOSED",
    "This transaction-bound executor was used after its transaction or savepoint settled.",
    { cause },
  );
}

/** Internal: the error for a transaction that PostgreSQL rolled back at COMMIT. */
export function rolledBack(cause?: unknown): StackError<"TRANSACTION_ROLLED_BACK"> {
  return new StackError(
    "TRANSACTION_ROLLED_BACK",
    "PostgreSQL rolled the transaction back instead of committing it.",
    { details: { reason: "commit_rolled_back" }, cause },
  );
}

/**
 * Internal: builds a transaction-bound executor whose savepoints are plain SAVEPOINT
 * statements on the same session (node-postgres, PGlite).
 *
 * A savepoint's executor is open only while its own callback runs and its parent is open,
 * so closing the transaction closes every savepoint inside it, even one whose callback
 * was not awaited. Otherwise a late savepoint statement would run on the session after
 * the transaction ended, possibly inside another caller's transaction on a pooled client.
 */
export function scopedExecutor(
  run: RunQuery,
  session: object,
  parentOpen: () => boolean = () => true,
  savepoints = { count: 0 },
): ScopedExecutor {
  let closed = false;
  const isOpen = () => !closed && parentOpen();
  const guarded: RunQuery = (sql, params) =>
    isOpen() ? run(sql, params) : Promise.reject(closedError());

  const executor: SqlExecutor = {
    [sqlSession]: session,
    async query<R>(sql: string, params: readonly unknown[]) {
      return { rows: (await guarded(sql, params)) as R[] };
    },
    async savepoint<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T> {
      if (!isOpen()) throw closedError();
      // One counter per transaction keeps nested savepoint names distinct.
      savepoints.count += 1;
      const name = `stack_kit_savepoint_${savepoints.count}`;
      await guarded(`SAVEPOINT ${name}`, []);
      const inner = scopedExecutor(run, session, isOpen, savepoints);
      let result: T;
      try {
        result = await fn(inner.executor);
      } catch (error) {
        inner.close();
        // The transaction already ended: there is no savepoint left to roll back to. Every
        // adapter reports this the same way, keeping the callback's error as the cause.
        if (!isOpen()) throw closedError(error);
        await rollbackTo(guarded, name);
        throw error;
      }
      inner.close();
      await guarded(`RELEASE SAVEPOINT ${name}`, []);
      return result;
    },
  };

  return {
    executor,
    close() {
      closed = true;
    },
  };
}

async function rollbackTo(run: RunQuery, name: string): Promise<void> {
  try {
    await run(`ROLLBACK TO SAVEPOINT ${name}`, []);
    await run(`RELEASE SAVEPOINT ${name}`, []);
  } catch (cleanupError) {
    // The callback's error is no longer the whole story: the transaction itself is broken.
    throw new StackError("DATABASE_ERROR", "Rolling back to a savepoint failed.", {
      details: { reason: "savepoint_rollback_failed" },
      cause: cleanupError,
    });
  }
}
