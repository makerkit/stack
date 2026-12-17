import type { SqlExecutor } from "@makerkit/stack-kit/sql";

// Numbers the SAVEPOINT statements of executors without `savepoint()`. Unique names are defence
// in depth: the service already keeps writes on one session from interleaving savepoints.
let savepointCount = 0;

/**
 * Runs `work` in a savepoint: the executor's own `savepoint` when it has one (every
 * transaction-bound executor from `@makerkit/stack-kit` does), otherwise SAVEPOINT statements.
 */
export async function savepoint<T>(
  tx: SqlExecutor,
  work: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  if (tx.savepoint) return tx.savepoint(work);
  const name = `bulk_operations_${++savepointCount}`;
  await tx.query(`SAVEPOINT ${name}`, []);
  let result: T;
  try {
    result = await work(tx);
  } catch (error) {
    await tx.query(`ROLLBACK TO SAVEPOINT ${name}`, []);
    await tx.query(`RELEASE SAVEPOINT ${name}`, []);
    throw error;
  }
  await tx.query(`RELEASE SAVEPOINT ${name}`, []);
  return result;
}
