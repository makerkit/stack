import { StackError } from "../index.ts";
import { sqlSession } from "./executor.ts";
import type { SqlExecutor, TransactionalSqlExecutor } from "./index.ts";
import { rolledBack, scopedExecutor, sessionToken } from "./scoped.ts";

// Structural node-postgres types keep `@types/pg` out of consumers' type dependencies.

/** The fields of a node-postgres `QueryResult` this adapter reads. */
export interface PgQueryResult {
  rows: unknown[];
  /** The command tag, such as `"COMMIT"` or `"ROLLBACK"`. */
  command: string;
}

/** A node-postgres `Client` or `PoolClient` that is connected and owned by the caller. */
export interface PgSession {
  query(text: string, values?: unknown[]): Promise<PgQueryResult | PgQueryResult[]>;
}

/** A node-postgres `PoolClient` borrowed from a {@link PgPool}. */
export interface PgPoolClient extends PgSession {
  release(destroy?: boolean): void;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

/** A node-postgres `Pool`. */
export interface PgPool extends PgSession {
  connect(): Promise<PgPoolClient>;
  readonly totalCount: number;
}

function isPool(source: PgPool | PgSession): source is PgPool {
  return (
    typeof (source as Partial<PgPool>).connect === "function" &&
    typeof (source as Partial<PgPool>).totalCount === "number"
  );
}

function rowsOf(result: PgQueryResult | PgQueryResult[]): unknown[] {
  // A multi-statement simple query resolves with one result per statement.
  const last = Array.isArray(result) ? result.at(-1) : result;
  return last?.rows ?? [];
}

function commandOf(result: PgQueryResult | PgQueryResult[]): string | undefined {
  return Array.isArray(result) ? result.at(-1)?.command : result.command;
}

function connectionError(cause: unknown): StackError<"DATABASE_ERROR"> {
  return new StackError("DATABASE_ERROR", "The database connection failed during a transaction.", {
    details: { reason: "connection_error" },
    cause,
  });
}

interface Settled<T> {
  readonly outcome: { readonly value: T } | { readonly error: unknown };
  /** BEGIN or COMMIT failed, or the connection broke: the session's state is unknown. */
  readonly sessionSuspect: boolean;
}

/** Runs one transaction on a session that the caller holds exclusively. Never throws. */
async function transact<T>(
  session: PgSession,
  fn: (tx: SqlExecutor) => Promise<T>,
  connectionFailure: () => unknown,
): Promise<Settled<T>> {
  const scope = scopedExecutor(async (sql, params) => {
    const failure = connectionFailure();
    if (failure !== undefined) throw connectionError(failure);
    return rowsOf(await session.query(sql, [...params]));
  }, sessionToken(session));
  let begun = false;
  let committing = false;

  try {
    await session.query("BEGIN");
    begun = true;
    const value = await fn(scope.executor);
    scope.close();
    committing = true;
    const commit = await session.query("COMMIT");
    const failure = connectionFailure();
    if (failure !== undefined) throw connectionError(failure);
    // node-postgres resolves COMMIT of an aborted transaction with a ROLLBACK tag.
    if (commandOf(commit) !== "COMMIT") throw rolledBack();
    return { outcome: { value }, sessionSuspect: false };
  } catch (error) {
    scope.close();
    const failure = connectionFailure();
    let thrown = failure === undefined ? error : connectionError(failure);
    let sessionSuspect = failure !== undefined || !begun || committing;
    if (begun && failure === undefined) {
      try {
        await session.query("ROLLBACK");
      } catch (rollbackError) {
        sessionSuspect = true;
        thrown = new StackError("DATABASE_ERROR", "Rolling back a transaction failed.", {
          details: { reason: "rollback_failed" },
          cause: rollbackError,
        });
      }
    }
    return { outcome: { error: thrown }, sessionSuspect };
  }
}

function unwrap<T>({ outcome }: Settled<T>): T {
  if ("error" in outcome) throw outcome.error;
  return outcome.value;
}

function poolExecutor(pool: PgPool): TransactionalSqlExecutor {
  return {
    async query<R>(sql: string, params: readonly unknown[]) {
      return { rows: rowsOf(await pool.query(sql, [...params])) as R[] };
    },
    async transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      // A borrowed client has no pool error listener; an unhandled 'error' would crash.
      let failure: unknown;
      const onError = (error: Error) => {
        failure ??= error;
      };
      client.on("error", onError);
      const settled = await transact(client, fn, () => failure);
      try {
        // Destroy a suspect client instead of returning it to the pool.
        client.release(settled.sessionSuspect || failure !== undefined);
      } catch (releaseError) {
        throw new StackError("DATABASE_ERROR", "Releasing a pooled client failed.", {
          details: { reason: "release_failed" },
          cause: releaseError,
        });
      } finally {
        client.removeListener("error", onError);
      }
      return unwrap(settled);
    },
  };
}

// Wrapping one physical client twice must not let another root see an open
// transaction. Keep the queue separate from queues for work inside a transaction.
const pgQueues = Symbol.for("@makerkit/stack-kit/sql/pg-root-queues");
const shared = globalThis as typeof globalThis & {
  [pgQueues]?: WeakMap<PgSession, Promise<unknown>>;
};
const queues = (shared[pgQueues] ??= new WeakMap<PgSession, Promise<unknown>>());

function sessionExecutor(session: PgSession): TransactionalSqlExecutor {
  // One session runs one transaction at a time: queue root work behind an open
  // transaction so it never runs inside it.
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const queue = queues.get(session) ?? Promise.resolve();
    const run = queue.then(task, task);
    queues.set(
      session,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  return {
    [sqlSession]: sessionToken(session),
    query<R>(sql: string, params: readonly unknown[]) {
      return exclusive(async () => ({
        rows: rowsOf(await session.query(sql, [...params])) as R[],
      }));
    },
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      return exclusive(async () => unwrap(await transact(session, fn, () => undefined)));
    },
  };
}

/**
 * Adapts node-postgres to {@link TransactionalSqlExecutor} without opening or closing
 * anything: the caller owns the pool or client.
 *
 * - With a `Pool`, queries use the pool and each transaction borrows one client. The
 *   client is destroyed instead of returned when BEGIN, COMMIT or ROLLBACK fails or the
 *   connection emits an error.
 * - With a connected `Client` (or a `PoolClient` the caller holds), all work runs on that
 *   session and root queries wait while a transaction is open. Inside a transaction use
 *   only the callback's executor: a root query there would wait for itself.
 *
 * COMMIT is verified: an aborted transaction that PostgreSQL rolls back rejects with
 * `TRANSACTION_ROLLED_BACK`. Transaction-bound executors provide `savepoint`, and reject
 * with `TRANSACTION_CLOSED` once their callback settles.
 *
 * @example
 * ```ts
 * import pg from "pg";
 * const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
 * ```
 */
export function fromPg(source: PgPool | PgSession): TransactionalSqlExecutor {
  return isPool(source) ? poolExecutor(source) : sessionExecutor(source);
}
