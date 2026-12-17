import { sqlSession, type SqlExecutor } from "@makerkit/stack-kit/sql";
import type { DrizzleTransaction } from "../types.ts";
import { query } from "./query.ts";
import { unwrapQueryError } from "./query-errors.ts";

interface NativeSession {
  readonly token: object;
  executor?: SqlExecutor | "expired";
  recordJoinedError?: (error: unknown) => void;
}

// Separate bundles can join one native handle. As with Stack Kit's queue, use
// weak keys so sharing the session neither retains nor mutates caller handles.
const registryKey = Symbol.for("@makerkit/booking-drizzle/native-sessions");
type Sessions = WeakMap<object, NativeSession>;
const registry = globalThis as typeof globalThis & { [registryKey]?: Sessions };

export function nativeSession(transaction: object, parentToken?: object): NativeSession {
  const sessions = (registry[registryKey] ??= new WeakMap<object, NativeSession>());
  let session = sessions.get(transaction);
  if (session === undefined) {
    session = { token: parentToken ?? Object.freeze({}) };
    sessions.set(transaction, session);
  }
  return session;
}

/** Preserve the identity of errors mapped by PostgreSQL inside a native savepoint. */
export function observeJoined<T>(transaction: object, operation: Promise<T>): Promise<T> {
  const record = nativeSession(transaction).recordJoinedError;
  if (record === undefined) return operation;

  return operation.catch((error: unknown) => {
    record(error);
    throw error;
  });
}

/**
 * Adapts an active native transaction without owning or retrying it.
 * Savepoints use Drizzle's nested transactions so the driver can recover its
 * session after a failed command. The caller owns the transaction's lifetime.
 */
export function createTransactionExecutor<Tx extends DrizzleTransaction<Tx>>(
  transaction: Tx,
  parentToken?: object,
): SqlExecutor {
  const { token } = nativeSession(transaction, parentToken);
  return {
    [sqlSession]: token,
    query: <R>(text: string, parameters: unknown[]) => query<R>(transaction, text, parameters),
    async savepoint<T>(fn: (savepoint: SqlExecutor) => Promise<T>): Promise<T> {
      try {
        // Some drivers transform array callback results. A box keeps T opaque.
        const result = await transaction.transaction(async (nested) => ({
          value: await fn(createTransactionExecutor(nested, token)),
        }));

        return result.value;
      } catch (error) {
        // Opening/releasing a savepoint can wrap diagnostics just like a query.
        throw unwrapQueryError(error);
      }
    },
  };
}
