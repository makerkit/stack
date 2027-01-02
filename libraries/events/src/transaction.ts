import {
  assertReadCommitted,
  runOnSession,
  withSerializedSavepoint,
} from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { EventsError } from "./validation.ts";

export function hostTransaction(joined: SqlExecutor): SqlExecutor {
  if (!joined || joined.transaction || typeof joined.query !== "function") {
    throw new EventsError(
      "TRANSACTION_REQUIRED",
      "Use the executor from the host transaction callback.",
    );
  }
  return joined;
}

export function transaction(executor: TransactionalSqlExecutor, joined?: SqlExecutor) {
  return async <T>(work: (tx: SqlExecutor) => Promise<T>) => {
    // The savepoint also covers hooks. Catching a refusal inside a host transaction cannot
    // accidentally commit a partial batch or a half applied identity merge.
    const checked = async (tx: SqlExecutor) => {
      await assertReadCommitted(tx);
      return work(tx);
    };
    return joined ? withSerializedSavepoint(joined, checked) : executor.transaction(checked);
  };
}

// A sibling read must never see a provisional write while its hook can still refuse it.
export function reader(executor: SqlExecutor, joined?: SqlExecutor): SqlExecutor {
  if (!joined) return executor;
  return {
    query: <T>(text: string, params: readonly unknown[]) =>
      runOnSession(joined, () => joined.query<T>(text, params)),
  };
}
