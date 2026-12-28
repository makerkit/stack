import { readBlocks, writeBlock } from "./internal/resource-blocks.ts";
import { BookingError, isBookingError } from "@makerkit/booking";
import { fromEpochMs } from "@makerkit/booking/adapter";
import type { BookingAdapter, BookingReads } from "@makerkit/booking/adapter";
import { checkSchema } from "./internal/check-schema.ts";
import {
  driverError,
  isTransactionAbortCode,
  normalizeDriverError,
  transactionError,
} from "./internal/driver-errors.ts";
import {
  executeCommand,
  finishSavepoint,
  runOwnedTransaction,
} from "./internal/execute-command.ts";
import { createBookingTypeReads } from "./internal/reads/booking-types.ts";
import { createBookingReads } from "./internal/reads/bookings.ts";
import { createEventReads } from "./internal/reads/events.ts";
import { createIdempotencyReads } from "./internal/reads/idempotency.ts";
import { createResourceReads } from "./internal/reads/resources.ts";
import { createScheduleReads } from "./internal/reads/schedules.ts";
import { validateSchemaName } from "./internal/schema-name.ts";
import type { ClockReading } from "./internal/reads/storage-time.ts";
import type { Clock } from "@makerkit/stack-kit";
import {
  runOnSession,
  sqlSession,
  type SqlExecutor,
  type TransactionalSqlExecutor,
} from "@makerkit/stack-kit/sql";

/** PostgreSQL adapter configuration; construction never migrates or opens connections. */
export interface PostgresAdapterOptions {
  /**
   * Dedicated SQL schema containing booking tables; defaults to `booking`.
   * Case is preserved and identifiers are quoted. Must match
   * `^[A-Za-z_][A-Za-z0-9_]{0,62}$`; public, information_schema and pg_* are rejected.
   * Booking cannot be installed into a schema another Stack library has migrated: its
   * immutable first migration creates the `schema_migrations` ledger itself (42P07).
   */
  schema?: string;
  /**
   * Checks minimum notice, original starts, hold and approval deadlines and claim expiry. Pass the
   * service's clock (for example `fakeClock()` from `@makerkit/stack-kit/testing`) so the
   * database agrees with it. Each attempt samples this clock. Holds and approvals
   * require a transactional executor to recheck their deadlines after lock waits.
   * For ordinary writes on query-only executors, the injected clock is sampled at dispatch.
   * Omit this option to use PostgreSQL time under lock.
   */
  clock?: Clock;
}

function invalidConfiguration(
  reason: "invalid_source" | "transaction_unsupported" | "invalid_transaction" | "invalid_clock",
  value: string,
): BookingError<"VALIDATION_FAILED"> {
  return new BookingError("VALIDATION_FAILED", "Invalid PostgreSQL adapter configuration.", {
    details: { reason, value },
  });
}

function isExecutor(value: unknown): value is SqlExecutor {
  if (typeof value !== "object" || value === null || !("query" in value)) return false;
  if (typeof value.query !== "function") return false;

  return (
    !("transaction" in value) ||
    value.transaction === undefined ||
    typeof value.transaction === "function"
  );
}

/** Validates the clock shape without calling it; construction performs no clock reads. */
function clockReading(clock: unknown): ClockReading | undefined {
  if (clock === undefined) return undefined;
  if (typeof clock !== "object" || clock === null || !("now" in clock)) {
    throw invalidConfiguration("invalid_clock", "clock");
  }
  const now = clock.now;
  if (typeof now !== "function") throw invalidConfiguration("invalid_clock", "clock");

  return () => {
    try {
      // The Clock contract requires a genuine Date; getTime rejects look-alikes.
      const milliseconds = Date.prototype.getTime.call(now.call(clock));
      return fromEpochMs(milliseconds);
    } catch {
      throw invalidConfiguration("invalid_clock", "clock_result");
    }
  };
}

function requireSupportedTransaction(
  joining: boolean,
  options?: { transaction?: SqlExecutor },
): void {
  if (options?.transaction === undefined) return;
  if (!joining) throw invalidConfiguration("transaction_unsupported", "transaction");
  if (!isExecutor(options.transaction))
    throw invalidConfiguration("invalid_transaction", "transaction");
}

// Separately bundled adapters can join one attempt. Share only the callbacks
// needed to check handle lifetime and identify mapped errors, never raw SQL errors.
type RecordMappedError = (error: BookingError) => void;
interface CompositionRegistry {
  handles: WeakMap<SqlExecutor, { isActive: () => boolean; record: RecordMappedError }>;
  sessions: WeakMap<object, RecordMappedError>;
}

const registryKey = Symbol.for("@makerkit/booking-postgres/compositions");
const registry = globalThis as typeof globalThis & { [registryKey]?: CompositionRegistry };

function compositions(): CompositionRegistry {
  return (registry[registryKey] ??= { handles: new WeakMap(), sessions: new WeakMap() });
}

async function runAdapterOperation<T>(
  transaction: SqlExecutor | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const tracked = transaction === undefined ? undefined : compositions().handles.get(transaction);
  if (tracked !== undefined) requireActive(tracked.isActive());

  try {
    return await fn();
  } catch (error) {
    // Read and command boundaries replace SQLSTATE with public BookingErrors. Remember
    // their identities so a callback's unrelated exception still propagates unchanged.
    const session = transaction?.[sqlSession];
    const record = tracked?.record ?? (session && compositions().sessions.get(session));
    if (
      record !== undefined &&
      isBookingError(error) &&
      (error.code === "CONCURRENCY_RETRY_EXHAUSTED" || error.details?.reason === "driver_error")
    ) {
      record(error);
    }
    throw error;
  }
}

function createReads<Tx extends SqlExecutor>(
  executor: SqlExecutor,
  schema: string,
  joining: boolean,
  now: ClockReading | undefined,
): BookingReads<Tx> {
  function guard<Input, Output>(
    read: (input: Input, options?: { transaction?: SqlExecutor }) => Promise<Output>,
  ) {
    return async (input: Input, options?: { transaction?: SqlExecutor }): Promise<Output> => {
      requireSupportedTransaction(joining, options);
      const transaction = options?.transaction;
      const run = () =>
        runAdapterOperation(transaction, () =>
          read(input, transaction === undefined ? {} : { transaction }),
        );

      if (transaction === undefined) return run();
      return runOnSession(transaction, run);
    };
  }

  const resources = createResourceReads(executor, schema);
  const schedules = createScheduleReads(executor, schema);
  const bookingTypes = createBookingTypeReads(executor, schema);
  const bookings = createBookingReads(executor, schema, now);
  const events = createEventReads(executor, schema);
  const idempotency = createIdempotencyReads(executor, schema, now);

  return {
    resources: {
      get: guard(resources.get.bind(resources)),
      list: guard(resources.list.bind(resources)),
    },
    schedules: {
      get: guard(schedules.get.bind(schedules)),
      list: guard(schedules.list.bind(schedules)),
    },
    bookingTypes: {
      get: guard(bookingTypes.get.bind(bookingTypes)),
      list: guard(bookingTypes.list.bind(bookingTypes)),
    },
    bookings: {
      get: guard(bookings.get.bind(bookings)),
      list: guard(bookings.list.bind(bookings)),
      findBlocking: guard(bookings.findBlocking.bind(bookings)),
      countForLimits: guard(bookings.countForLimits!.bind(bookings)),
      listDueHolds: guard(bookings.listDueHolds!.bind(bookings)),
      listSeries: guard(bookings.listSeries!.bind(bookings)),
    },
    events: { list: guard(events.list.bind(events)) },
    idempotency: { find: guard(idempotency.find.bind(idempotency)) },
  };
}

interface CompositionState {
  active: boolean;
  sessionErrors: Set<unknown>;
  pending: Set<Promise<unknown>>;
  failure?: { error: unknown };
  abort?: { error: unknown };
  callbackFailure?: { error: unknown };
}

let compositionSavepointSequence = 0n;

function requireActive(active: boolean): void {
  if (!active) throw invalidConfiguration("invalid_transaction", "transaction");
}

function recordSessionFailure(state: CompositionState, error: unknown, inSavepoint: boolean): void {
  state.sessionErrors.add(error);
  if (isTransactionAbortCode(normalizeDriverError(error).code)) state.abort ??= { error };
  if (!inSavepoint) state.failure ??= { error };
}

async function manualSavepoint<T>(
  session: SqlExecutor,
  fn: (inner: SqlExecutor) => Promise<T>,
): Promise<T> {
  compositionSavepointSequence++;
  const name = `"booking_composition_${compositionSavepointSequence}"`;
  await session.query(`SAVEPOINT ${name}`, []);

  let result: T;
  try {
    result = await fn(session);
  } catch (error) {
    await finishSavepoint(session, name, true);
    throw error;
  }

  await finishSavepoint(session, name, false);
  return result;
}

/** Tracks failures separately inside savepoints, where ordinary errors can be recovered. */
function trackedSession(
  session: SqlExecutor,
  state: CompositionState,
  inSavepoint = false,
  parentActive: () => boolean = () => true,
): { transaction: SqlExecutor; deactivate: () => void } {
  let active = true;
  const isActive = () => active && state.active && parentActive();
  const transaction: SqlExecutor = {
    [sqlSession]: session[sqlSession],
    async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
      requireActive(isActive());
      try {
        return await session.query<R>(sql, params);
      } catch (error) {
        recordSessionFailure(state, error, inSavepoint);
        throw error;
      }
    },
    async savepoint<T>(fn: (inner: SqlExecutor) => Promise<T>): Promise<T> {
      requireActive(isActive());
      const result = runTrackedSavepoint(session, state, inSavepoint, isActive, fn);
      state.pending.add(result);
      const remove = () => {
        state.pending.delete(result);
      };
      void result.then(remove, remove);
      return result;
    },
  };
  const record: RecordMappedError = (error) => {
    if (state.abort !== undefined) state.sessionErrors.add(error);
  };
  const { handles, sessions } = compositions();
  handles.set(transaction, { isActive, record });
  // Savepoints expire independently. Wrappers inherit only the root attempt's
  // error tracking via the opaque session token.
  const identity = inSavepoint ? undefined : session[sqlSession];
  if (identity) sessions.set(identity, record);
  return {
    transaction,
    deactivate: () => {
      active = false;
      if (identity) sessions.delete(identity);
    },
  };
}

async function runTrackedSavepoint<T>(
  session: SqlExecutor,
  state: CompositionState,
  inSavepoint: boolean,
  isActive: () => boolean,
  fn: (inner: SqlExecutor) => Promise<T>,
): Promise<T> {
  let callbackFailure: { error: unknown } | undefined;
  const run = async (inner: SqlExecutor): Promise<T> => {
    try {
      requireActive(isActive());
      const child = trackedSession(inner, state, true, isActive);
      try {
        return await fn(child.transaction);
      } finally {
        child.deactivate();
      }
    } catch (error) {
      callbackFailure = { error };
      throw error;
    }
  };

  try {
    if (session.savepoint !== undefined) return await session.savepoint(run);
    return await manualSavepoint(session, run);
  } catch (error) {
    // Recovered query errors do not poison the outer transaction; failed cleanup does.
    if (error instanceof BookingError && error.details?.reason === "transaction_cleanup_failed") {
      state.failure = { error };
    } else if (callbackFailure?.error !== error) {
      recordSessionFailure(state, error, inSavepoint);
    }
    throw error;
  }
}

async function runCompositionAttempt<T>(
  session: SqlExecutor,
  state: CompositionState,
  fn: (transaction: SqlExecutor) => Promise<T>,
): Promise<T> {
  const tracked = trackedSession(session, state);
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await fn(tracked.transaction) };
  } catch (error) {
    outcome = { error };
  } finally {
    state.active = false;
    tracked.deactivate();
    // A started savepoint must finish its cleanup before COMMIT/ROLLBACK. Expiring
    // the handles first rejects un-awaited work without touching a future borrower.
    await Promise.allSettled(state.pending);
  }

  if ("error" in outcome) {
    const error = outcome.error;
    if (error instanceof BookingError && error.details?.reason === "transaction_cleanup_failed") {
      throw error;
    }
    if (state.abort !== undefined && state.sessionErrors.has(error)) {
      throw state.abort.error;
    }
    if (state.sessionErrors.has(error)) throw driverError();
    state.callbackFailure = { error };
    throw error;
  }

  if (state.failure !== undefined) {
    if (state.failure.error instanceof BookingError) throw state.failure.error;
    if (state.abort === undefined) throw driverError();
  }
  if (state.abort !== undefined) throw state.abort.error;
  return outcome.value;
}

async function runComposition<T>(
  executor: TransactionalSqlExecutor,
  fn: (transaction: SqlExecutor) => Promise<T>,
  deferRecurringEvents?: true,
): Promise<T> {
  let state: CompositionState = { active: false, sessionErrors: new Set(), pending: new Set() };
  try {
    return await runOwnedTransaction(
      executor,
      async (session) => {
        state = { active: true, sessionErrors: new Set(), pending: new Set() };
        if (deferRecurringEvents) {
          await session.query(
            "SELECT pg_catalog.set_config('booking.defer_series_events', 'on', true)",
            [],
          );
        }
        return runCompositionAttempt(session, state, fn);
      },
      {
        // Independent owned commands have their own retry budget; only an abort
        // observed on this session can replay the composition callback.
        shouldRetry: (error) => {
          if (state.callbackFailure?.error === error) return false;
          if (state.abort !== undefined && error === state.abort.error) return true;
          return isTransactionAbortCode(normalizeDriverError(error).code);
        },
      },
    );
  } catch (error) {
    if (state.callbackFailure?.error === error || error instanceof BookingError) throw error;
    throw transactionError(error);
  }
}

/**
 * Creates a joining adapter over a transport that owns exclusive transaction sessions,
 * such as `fromPg(pool)`, `fromPostgresJs(sql)` or `fromPGlite(db)` from
 * `@makerkit/stack-kit/sql/*`. Its transaction(fn) owns one transaction and may run fn up
 * to three times on deadlock/serialization aborts; keep external side effects retry-safe.
 * The caller owns and closes the transport. Reads and commands join an active exclusive
 * session through their transaction option; joined calls never retry that session.
 * Call checkSchema() at startup; the schema is never auto-installed.
 */
export function postgresAdapter(
  executor: TransactionalSqlExecutor,
  options?: PostgresAdapterOptions,
): BookingAdapter<SqlExecutor>;
/**
 * Creates a conservatively typed adapter for a possibly query-only transport.
 * A query-only executor runs each standalone command as one atomic statement,
 * without automatic retries, transaction joining or transaction(fn).
 * Runtime joining follows the callable transaction method; use the transactional
 * overload when that capability is statically known. Construction performs no I/O.
 */
export function postgresAdapter(
  executor: SqlExecutor,
  options?: PostgresAdapterOptions,
): BookingAdapter<never>;
export function postgresAdapter(
  executor: SqlExecutor,
  options: PostgresAdapterOptions = {},
): BookingAdapter<SqlExecutor> | BookingAdapter<never> {
  const schema = validateSchemaName(options.schema);
  if (!isExecutor(executor)) throw invalidConfiguration("invalid_source", "executor");
  const now = clockReading(options.clock);

  const transaction = executor.transaction?.bind(executor);
  const joining = transaction !== undefined;
  const common = {
    id: "postgres",
    contractVersion: 1 as const,
    blocks: {
      async read(input, options) {
        requireSupportedTransaction(joining, options);
        const tx = options?.transaction;
        return runAdapterOperation(tx, () => readBlocks(executor, schema, input, tx));
      },
      async write(command, options) {
        requireSupportedTransaction(joining, options);
        const tx = options?.transaction;
        return runAdapterOperation(tx, () => writeBlock(executor, schema, command, now, tx));
      },
    },
    async execute(command, executionOptions) {
      requireSupportedTransaction(joining, executionOptions);
      const transaction = executionOptions?.transaction;
      return runAdapterOperation(transaction, () =>
        executeCommand(executor, command, {
          schema,
          ...(transaction === undefined ? {} : { transaction }),
          ...(now === undefined ? {} : { now }),
        }),
      );
    },
    async checkSchema() {
      return checkSchema({ executor, schema });
    },
  } satisfies Pick<
    BookingAdapter<SqlExecutor>,
    "id" | "contractVersion" | "execute" | "checkSchema" | "blocks"
  >;

  if (transaction !== undefined) {
    const owner = { query: executor.query.bind(executor), transaction };
    return {
      ...common,
      capabilities: {
        joinTransaction: true,
        roundRobin: true,
        historicalRoundRobin: true,
        bookingTransfers: true,
        multiResourceList: true,
        capacity: true,
        holds: true,
        approvals: true,
        bookingLimits: true,
        bookingLimitTimeZones: true,
        recurringBookings: true,
      },
      read: createReads<SqlExecutor>(executor, schema, true, now),
      transaction: <T>(
        fn: (transaction: SqlExecutor) => Promise<T>,
        options?: { readonly deferRecurringEvents?: true },
      ): Promise<T> => runComposition(owner, fn, options?.deferRecurringEvents),
    };
  }

  return {
    ...common,
    capabilities: {
      joinTransaction: false,
      roundRobin: true,
      bookingTransfers: true,
      multiResourceList: true,
      capacity: true,
      // A clocked decision needs a rollback boundary after checking the lock.
      ...(now === undefined ? { holds: true as const, approvals: true as const } : {}),
      bookingLimits: true,
      bookingLimitTimeZones: true,
    },
    read: createReads<never>(executor, schema, false, now),
  };
}
