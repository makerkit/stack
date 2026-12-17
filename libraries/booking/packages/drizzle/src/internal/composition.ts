import { BookingError, isBookingError } from "@makerkit/booking";
import { sqlSession, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { driverError, unwrapQueryError } from "./query-errors.ts";
import { observeSessionQueries } from "./session-queries.ts";
import { nativeSession } from "./transaction-executor.ts";
import type { DrizzleTransaction } from "../types.ts";

function inactiveComposition(): BookingError {
  return new BookingError("VALIDATION_FAILED", "Inactive Drizzle composition.", {
    details: { reason: "invalid_transaction", value: "transaction" },
  });
}

/**
 * Associates native handles with PostgreSQL's tracked executor for one composition.
 * Each composition owns its bridge, so concurrent callbacks cannot share a session.
 */
export function createComposition<Tx extends DrizzleTransaction<Tx>>() {
  let current: Tx | undefined;
  let active = false;
  let nativeAbort: unknown;
  let observedFailedTransaction = false;
  let callbackCompleted = false;
  const abortErrors = new Set<unknown>();
  const handles = new Set<Tx>();

  function assertActive(native: Tx): void {
    if (!active || !handles.has(native) || nativeSession(native).executor === "expired") {
      throw inactiveComposition();
    }
  }

  function recordNativeFailure(error: unknown): void {
    if (typeof error !== "object" || error === null || !("code" in error)) return;
    if (error.code === "40001" || error.code === "40P01") {
      nativeAbort ??= error;
      abortErrors.add(error);
    } else if (error.code === "25P02") {
      // A queued statement can report "transaction aborted" before the
      // originating promise rejects. Correlate at callback settlement.
      // 25P02 alone never authorizes a retry.
      observedFailedTransaction = true;
      abortErrors.add(error);
    }
  }

  function secondaryDriverError(error: unknown): boolean {
    return (
      observedFailedTransaction &&
      isBookingError(error, "ADAPTER_ERROR") &&
      error.details?.reason === "driver_error"
    );
  }

  function recordJoinedError(error: unknown): void {
    if (secondaryDriverError(error) || isBookingError(error, "CONCURRENCY_RETRY_EXHAUSTED")) {
      abortErrors.add(error);
    }
  }

  function expire(native: Tx): void {
    handles.delete(native);
    const session = nativeSession(native);
    session.executor = "expired";
    delete session.recordJoinedError;
  }

  function track(native: Tx, parent?: Tx): void {
    handles.add(native);
    // A child can use its own savepoint client, but it shares the parent's
    // queue token and must route retries to the same owning attempt.
    const session = parent === undefined ? undefined : nativeSession(parent);
    const executor = session?.executor;
    const token = executor && executor !== "expired" ? executor[sqlSession] : session?.token;
    const handle = nativeSession(native, token);
    handle.recordJoinedError = recordJoinedError;

    observeSessionQueries(
      native,
      parent,
      () => assertActive(native),
      (error) => recordNativeFailure(unwrapQueryError(error)),
    );

    const execute = Reflect.get(native, "execute") as Tx["execute"];
    native.execute = new Proxy(execute, {
      async apply(execute, receiver, args) {
        assertActive(native);
        try {
          return await Reflect.apply(execute, receiver, args);
        } catch (error) {
          recordNativeFailure(unwrapQueryError(error));
          throw error;
        }
      },
    });

    const nestedTransaction = native.transaction.bind(native);
    native.transaction = async (fn) => {
      assertActive(native);
      let child: Tx | undefined;
      let entered = false;
      try {
        return await nestedTransaction(async (nested) => {
          entered = true;
          // Drivers can reuse the parent handle or supply a separate savepoint client.
          if (!handles.has(nested)) {
            child = nested;
            track(nested, native);
          }
          return fn(nested);
        });
      } catch (error) {
        // postgres.js can issue SAVEPOINT directly on the connection,
        // bypassing execute. Only a failure before entry is known to be
        // from opening that savepoint rather than the application callback.
        if (!entered) recordNativeFailure(unwrapQueryError(error));
        throw error;
      } finally {
        // Drizzle still uses the child for RELEASE or ROLLBACK after fn settles.
        if (child !== undefined) expire(child);
      }
    };
  }

  return {
    isActive: () => active,
    assertActive,
    recordNativeFailure,
    async runSession<T>(native: Tx, run: () => Promise<T>): Promise<T> {
      nativeAbort = undefined;
      observedFailedTransaction = false;
      callbackCompleted = false;
      track(native);
      current = native;
      active = true;

      try {
        const value = await run();
        if (nativeAbort !== undefined) throw nativeAbort;
        return value;
      } catch (error) {
        // A joined operation already in flight may report 25P02 after a native
        // abort. PostgreSQL can surface its mapped failure after the callback
        // returns. Preserve the cause, but never replace an application error.
        if (callbackCompleted && nativeAbort !== undefined && secondaryDriverError(error)) {
          throw nativeAbort;
        }
        throw error;
      } finally {
        active = false;
        current = undefined;
        for (const handle of handles) expire(handle);
        abortErrors.clear();
      }
    },
    async runCallback<T>(tracked: SqlExecutor, fn: (native: Tx) => Promise<T>): Promise<T> {
      const native = current;
      if (native === undefined) {
        throw inactiveComposition();
      }
      // Preserve the exact executor: PostgreSQL associates mapped read/command
      // errors with it, and its savepoint method tracks recoverable failures.
      nativeSession(native).executor = tracked;

      try {
        const result = await fn(native);
        callbackCompleted = true;
        return result;
      } catch (error) {
        const unwrapped = unwrapQueryError(error);

        // A known Drizzle wrapper establishes query provenance for custom
        // drivers. A callback's own SQLSTATE-shaped error is never a retry signal.
        if (unwrapped !== error) recordNativeFailure(unwrapped);

        if (nativeAbort !== undefined && abortErrors.has(unwrapped)) {
          // Throw outside PostgreSQL's callback boundary so its owner can retry
          // the complete composition rather than preserve an application error.
          callbackCompleted = true;
          return undefined as T;
        }
        if (unwrapped !== error) {
          throw driverError();
        }
        throw error;
      } finally {
        active = false;
        expire(native);
      }
    },
  };
}

/** One owned composition's bridge between native handles and the tracked executor. */
export type Composition<Tx extends DrizzleTransaction<Tx>> = ReturnType<
  typeof createComposition<Tx>
>;
