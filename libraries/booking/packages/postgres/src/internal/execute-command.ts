import { BookingError } from "@makerkit/booking";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import {
  runOnSession,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";
import { decodeCommandResult, encodeCommand } from "./command-codec.ts";
import {
  concurrencyError,
  driverError,
  isAllocationConflict,
  isTransactionAbortCode,
  normalizeDriverError,
} from "./driver-errors.ts";
import type { ClockReading } from "./reads/storage-time.ts";
import { quoteSchemaName } from "./schema-name.ts";

interface RetryDependencies {
  sleep?: (milliseconds: number) => Promise<void>;
  jitter?: () => number;
  shouldRetry?: (error: unknown) => boolean;
}

interface ExecuteOptions extends RetryDependencies {
  schema?: string;
  transaction?: SqlExecutor;
  /** Sample inside each attempt, after connection acquisition and joined work. */
  now?: ClockReading;
}

let savepointSequence = 0n;

function isTransactionAbort(error: unknown): boolean {
  // Joined commands normalize SQLSTATE before composition's owning boundary sees it.
  if (error instanceof BookingError) {
    return error.code === "CONCURRENCY_RETRY_EXHAUSTED" && error.retryable;
  }

  return isTransactionAbortCode(normalizeDriverError(error).code);
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Retries the complete owned transaction, including commit, only after definite aborts.
 * Other errors remain private for the calling adapter boundary to normalize.
 */
export async function runOwnedTransaction<T>(
  executor: TransactionalSqlExecutor,
  fn: (transaction: SqlExecutor) => Promise<T>,
  dependencies: RetryDependencies = {},
): Promise<T> {
  const pause = dependencies.sleep ?? sleep;
  const jitter = dependencies.jitter ?? Math.random;

  for (let attempt = 1; ; attempt++) {
    try {
      return await executor.transaction(fn);
    } catch (error) {
      if (!(dependencies.shouldRetry ?? isTransactionAbort)(error)) throw error;
      if (attempt === 3) throw concurrencyError();

      // Two bounded delays: 10–20 ms and 20–40 ms. Retry only after rollback settles.
      const baseDelay = 10 * 2 ** (attempt - 1);
      const random = jitter();
      const boundedRandom = Number.isFinite(random) ? Math.max(0, Math.min(1, random)) : 0;
      await pause(baseDelay + Math.floor(baseDelay * boundedRandom));
    }
  }
}

/** Closes a manual savepoint, rolling back to it first when asked. */
export async function finishSavepoint(
  transaction: SqlExecutor,
  name: string,
  rollback: boolean,
): Promise<void> {
  try {
    if (rollback) await transaction.query(`ROLLBACK TO SAVEPOINT ${name}`, []);
    await transaction.query(`RELEASE SAVEPOINT ${name}`, []);
  } catch {
    // Cleanup failure overrides the command outcome: session state is now uncertain.
    throw new BookingError("ADAPTER_ERROR", "PostgreSQL transaction cleanup failed.", {
      details: { reason: "transaction_cleanup_failed", value: "savepoint" },
    });
  }
}

/** Thrown inside a driver savepoint so the driver rolls back an expected command failure. */
class ExpectedCommandFailure extends Error {
  readonly result: CommandResult;

  constructor(result: CommandResult) {
    super("expected command failure");
    this.result = result;
  }
}

/**
 * Runs the command in the driver's own savepoint. An expected failure (ok: false) must
 * still roll back, so it is thrown through the savepoint and turned back into a result.
 */
async function executeInDriverSavepoint(
  savepoint: NonNullable<SqlExecutor["savepoint"]>,
  run: (executor: SqlExecutor) => Promise<CommandResult>,
): Promise<CommandResult> {
  try {
    return await savepoint(async (executor) => {
      const result = await run(executor);
      if (!result.ok) throw new ExpectedCommandFailure(result);
      return result;
    });
  } catch (error) {
    if (error instanceof ExpectedCommandFailure) return error.result;
    throw error;
  }
}

async function executeJoinedNow(
  transaction: SqlExecutor,
  run: (executor: SqlExecutor) => Promise<CommandResult>,
): Promise<CommandResult> {
  const driverSavepoint = transaction.savepoint?.bind(transaction);
  if (driverSavepoint !== undefined) {
    return await executeInDriverSavepoint(driverSavepoint, run);
  }

  savepointSequence++;
  const name = `"booking_command_${savepointSequence}"`;
  await transaction.query(`SAVEPOINT ${name}`, []);

  let result: CommandResult;
  try {
    result = await run(transaction);
  } catch (error) {
    await finishSavepoint(transaction, name, true);
    throw error;
  }

  await finishSavepoint(transaction, name, !result.ok);
  return result;
}

function commandErrorReason(error: unknown): string | undefined {
  const { code } = normalizeDriverError(error);
  let message: unknown;
  try {
    if (typeof error === "object" && error !== null) message = Reflect.get(error, "message");
  } catch {
    return undefined;
  }

  if (code === "22023" && message === "command_invalid") return message;
  if (
    code === "PBC02" &&
    (message === "idempotency_hash_version_unsupported" || message === "idempotency_state_invalid")
  )
    return message;

  return undefined;
}

function normalizeCommandError(error: unknown): CommandResult {
  if (error instanceof BookingError) throw error;
  if (isTransactionAbort(error)) throw concurrencyError();
  if (isAllocationConflict(normalizeDriverError(error))) {
    return { ok: false, reason: "conflict" };
  }

  const reason = commandErrorReason(error);
  if (reason !== undefined) {
    throw new BookingError("ADAPTER_ERROR", "Booking command failed.", {
      details: { reason, value: "command" },
    });
  }

  throw driverError();
}

// A scheduled cutoff is at or before the start. Only manual admission extends
// through the last millisecond of the visit. It needs a post-lock clock check.
function admitsAfterStart(command: BookingCommand): boolean {
  if (!("admission" in command) || command.admission?.noticeThrough === undefined) return false;
  const start = "booking" in command ? command.booking.startsAt : command.startsAt;
  return command.admission.noticeThrough > start;
}

function deadlineFor(command: BookingCommand) {
  if (command.type === "booking.setStatus") {
    if (command.approvalAction === "approve") return "approval_expired";
    if (command.holdAction === "confirm") return "hold_expired";
  }
  if ("booking" in command) {
    if (command.requestApproval) return "approval_expired";
    if (command.holdTtlMinutes !== undefined) return "hold_expired";
  }
  return undefined;
}

/**
 * An application clock can advance while PostgreSQL waits for a lock. Check the
 * stored deadline again before releasing the write lock. A refusal must unwind
 * the event and idempotency claim along with the reservation.
 */
async function checkDeadline(
  session: SqlExecutor,
  schema: string,
  tenantId: string,
  bookingId: string | null,
  reason: "approval_expired" | "hold_expired",
  now: string,
): Promise<void> {
  const column = reason === "approval_expired" ? "starts_at" : "hold_expires_at";
  const { rows } = await session.query<{ timely: boolean }>(
    `SELECT $3::timestamptz < ${column} AS timely
       FROM ${schema}.bookings WHERE tenant_id = $1 AND id = $2`,
    [tenantId, bookingId, now],
  );
  const timely = rows[0]?.timely;
  if (typeof timely !== "boolean") throw driverError();
  if (!timely) throw new ExpectedCommandFailure({ ok: false, reason });
}

/** Compare both cutoffs to the same post-lock clock sample. No extra read for ordinary bookings. */
async function checkClockedWrite(
  session: SqlExecutor,
  schema: string,
  command: BookingCommand,
  bookingId: string | null,
  now: ClockReading,
): Promise<void> {
  const original = "originalStartsAt" in command ? command.originalStartsAt : undefined;
  const notice = "admission" in command ? command.admission?.noticeThrough : undefined;
  const deadline = deadlineFor(command);
  if (!original && !notice && !deadline) return;

  const decision = now();
  if (deadline) {
    await checkDeadline(session, schema, command.tenantId, bookingId, deadline, decision);
  }
  if (original && decision >= original) {
    throw new ExpectedCommandFailure({ ok: false, reason: "booking_started" });
  }
  if (notice && decision > notice) {
    throw new ExpectedCommandFailure({ ok: false, reason: "min_notice" });
  }
}

type PoolIdentity = { tenantId: string; bookingTypeId: string };

/**
 * The released command always awards a turn. Lock its type row before reading
 * the previous host so a concurrent live award can never be overwritten.
 * Both queries and the command share one transaction or joined savepoint.
 */
async function preserveRotation(
  session: SqlExecutor,
  schema: string,
  pool: PoolIdentity,
  write: () => Promise<CommandResult>,
): Promise<CommandResult> {
  const identity = [pool.tenantId, pool.bookingTypeId];
  const { rows } = await session.query<{ last_awarded_resource_id: string | null }>(
    `SELECT last_awarded_resource_id FROM ${schema}.booking_types
     WHERE tenant_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    identity,
  );
  const previous = rows[0]?.last_awarded_resource_id;
  const result = await write();
  // The command owns replay and version checks, even if the type disappeared.
  if (!result.ok || result.replayed) return result;
  if (previous !== null && typeof previous !== "string") throw driverError();

  const restored = await session.query(
    `UPDATE ${schema}.booking_types SET last_awarded_resource_id = $3
     WHERE tenant_id = $1 AND id = $2 RETURNING id`,
    [...identity, previous],
  );
  if (restored.rows.length !== 1) throw driverError();
  return result;
}

/** Executes one encoded command atomically, owning a transaction or joining via a savepoint. */
export async function executeCommand(
  executor: SqlExecutor,
  command: BookingCommand,
  options: ExecuteOptions = {},
): Promise<CommandResult> {
  // Caller errors must be detected before borrowing a session or opening a savepoint.
  const encoded = encodeCommand(command);
  const now = options.now;
  // Snapshot even nested caller input before yielding. Only the clock changes on retry.
  const clocked =
    now === undefined ? undefined : (JSON.parse(encoded) as BookingCommand & { v: number });
  // Do not downgrade guarded commands when adding an injected timestamp.
  const wireVersion = Math.max(clocked?.v ?? 1, 10);
  if (
    clocked &&
    !options.transaction &&
    !executor.transaction &&
    (deadlineFor(clocked) || admitsAfterStart(clocked))
  ) {
    throw new BookingError("VALIDATION_FAILED", "Clocked deadlines require a transaction.", {
      details: { reason: "transaction_unsupported", value: "clock" },
    });
  }
  const schema = quoteSchemaName(options.schema);
  let historicalPool: PoolIdentity | undefined;
  if (command.type === "booking.createRoundRobin" && command.preserveRotation) {
    if (!options.transaction && !executor.transaction) {
      throw new BookingError("VALIDATION_FAILED", "Preserving rotation requires a transaction.", {
        details: { reason: "transaction_unsupported", value: "preserveRotation" },
      });
    }
    historicalPool = { tenantId: command.tenantId, bookingTypeId: command.booking.bookingTypeId };
  }

  const write = async (session: SqlExecutor): Promise<CommandResult> => {
    // The command travels as already-encoded text. Casting through text stops drivers that
    // infer parameter types (postgres.js) from JSON-encoding it a second time as jsonb.
    const { rows } = await session.query<{ result: unknown }>(
      `SELECT ${schema}.execute_command($1::text::jsonb) AS result`,
      [now === undefined ? encoded : JSON.stringify({ ...clocked, v: wireVersion, now: now() })],
    );
    const result = decodeCommandResult(rows.length === 1 ? rows[0]?.result : undefined);
    if (
      clocked &&
      now &&
      result.ok &&
      !result.replayed &&
      (options.transaction || executor.transaction)
    ) {
      await checkClockedWrite(session, schema, clocked, result.bookingId, now);
    }
    return result;
  };

  const run = (session: SqlExecutor) => {
    if (!historicalPool) return write(session);
    return preserveRotation(session, schema, historicalPool, () => write(session));
  };

  try {
    if (options.transaction !== undefined) {
      const transaction = options.transaction;
      return await runOnSession(transaction, () => executeJoinedNow(transaction, run));
    }

    const transaction = executor.transaction?.bind(executor);
    if (transaction !== undefined) {
      return await runOwnedTransaction(
        { query: executor.query.bind(executor), transaction },
        run,
        options,
      );
    }

    return await run(executor);
  } catch (error) {
    if (error instanceof ExpectedCommandFailure) return error.result;
    return normalizeCommandError(error);
  }
}
