import { sqlSession } from "./executor.ts";
import type { SqlExecutor } from "./executor.ts";
import { scopedExecutor } from "./scoped.ts";

// Bundled libraries can load separate copies of the kit while sharing an executor.
// Share completion signals, never query results or errors.
const registryKey = Symbol.for("@makerkit/stack-kit/sql/session-queues");
type Queues = WeakMap<object, Promise<void>>;
const registry = globalThis as typeof globalThis & { [registryKey]?: Queues };

/**
 * Runs an operation after earlier operations queued on this transaction's session.
 * Wrappers must forward [sqlSession]. Without a session token only callers sharing
 * the exact executor are coordinated. Do not wait on the same queue from inside work.
 */
export async function runOnSession<T>(tx: SqlExecutor, work: () => Promise<T>): Promise<T> {
  const tails = (registry[registryKey] ??= new WeakMap<object, Promise<void>>());
  const key = tx[sqlSession] ?? tx;
  const previous = tails.get(key) ?? Promise.resolve();
  const running = previous.then(() => work());
  const settled = running.then(
    () => undefined,
    () => undefined,
  );
  tails.set(key, settled);
  try {
    return await running;
  } finally {
    if (tails.get(key) === settled) tails.delete(key);
  }
}

// The outer queue is reserved. A local token lets wrappers and native child
// savepoints coordinate without waiting for the operation that is awaiting them.
function borrowed(tx: SqlExecutor, session: object): SqlExecutor {
  const savepoint = tx.savepoint?.bind(tx);
  return {
    [sqlSession]: session,
    query: (text, params) => tx.query(text, params),
    ...(savepoint
      ? {
          savepoint: (work) => savepoint((child) => work(borrowed(child, session))),
        }
      : {}),
  };
}

/**
 * Queues the entire savepoint, including any rollback, on a transaction's session.
 * The callback receives an exclusive executor with a local session token for nested
 * work. Direct SQL on the outer executor must wait for this operation to settle.
 */
export function withSerializedSavepoint<T>(
  tx: SqlExecutor,
  work: (inner: SqlExecutor) => Promise<T>,
): Promise<T> {
  return runOnSession(tx, async () => {
    const inside = (inner: SqlExecutor) => work(borrowed(inner, Object.freeze({})));
    if (tx.savepoint) return tx.savepoint(inside);

    // Query-only adapters use the same SQL savepoints and lifetime checks as pg.
    const scope = scopedExecutor(
      async (text, params) => (await tx.query(text, params)).rows,
      tx[sqlSession] ?? tx,
    );
    try {
      return await scope.executor.savepoint!(inside);
    } finally {
      scope.close();
    }
  });
}
