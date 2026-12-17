import { StackError } from "../index.ts";
import type { SqlExecutor } from "./executor.ts";

// PostgreSQL accepts SAVEPOINT only inside a transaction block, so the probe fails with
// 25P01 on an autocommit executor. Sent as one message, it costs no extra round trip.
const transactionProbe = `SAVEPOINT stack_kit_isolation_probe;
RELEASE SAVEPOINT stack_kit_isolation_probe`;
const probe = `${transactionProbe};
SELECT pg_catalog.current_setting('transaction_isolation') AS isolation`;

const noActiveTransaction = "25P01";

function sqlState(error: unknown): unknown {
  return typeof error === "object" && error !== null
    ? (error as { code?: unknown }).code
    : undefined;
}

/**
 * Checks whether PostgreSQL is in a transaction at any isolation level.
 * Returns false for autocommit. Closed executors and other database errors still throw.
 */
export async function isInTransaction(executor: SqlExecutor): Promise<boolean> {
  try {
    await executor.query(transactionProbe, []);
    return true;
  } catch (error) {
    if (sqlState(error) === noActiveTransaction) return false;
    throw error;
  }
}

/**
 * Throws unless the executor runs inside a transaction at READ COMMITTED.
 *
 * Call it inside a transaction before logic that waits on a lock and then expects its
 * next statement to see the lock holder's commit. Under REPEATABLE READ or SERIALIZABLE
 * the snapshot predates the wait, so such checks would read stale rows. Outside a
 * transaction (a root pool executor) each statement commits on its own and releases its
 * row locks, so the guarantee does not hold either.
 *
 * @throws `StackError` with code `UNSUPPORTED_ISOLATION` and details `{ isolation, reason }`:
 *   reason `"isolation_level"` with the level found, or `"no_transaction"` with
 *   `isolation: null`.
 */
export async function assertReadCommitted(executor: SqlExecutor): Promise<void> {
  let isolation: unknown;
  try {
    const { rows } = await executor.query<{ isolation: unknown }>(probe, []);
    isolation = rows[0]?.isolation;
  } catch (error) {
    if (sqlState(error) !== noActiveTransaction) throw error;
    throw new StackError(
      "UNSUPPORTED_ISOLATION",
      "This operation must run inside a READ COMMITTED transaction.",
      { details: { isolation: null, reason: "no_transaction" }, cause: error },
    );
  }
  if (isolation === "read committed") return;

  throw new StackError("UNSUPPORTED_ISOLATION", "This operation requires READ COMMITTED.", {
    details: {
      isolation: typeof isolation === "string" ? isolation : null,
      reason: "isolation_level",
    },
  });
}
