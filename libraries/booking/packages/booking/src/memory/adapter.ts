import { readBlocks, writeBlock } from "./blocks.ts";
import { BookingError, isBookingError } from "@makerkit/booking-core";
import type { Clock } from "@makerkit/booking-core";
import { isClock, readClockMs, systemClock } from "../internal/clock.ts";
import type { BookingAdapter } from "../adapter.ts";
import { dispatch, prepareBlockCommand, prepareCommand } from "./execute.ts";
import { createMutex } from "./mutex.ts";
import { createReads } from "./reads.ts";
import { adapterError, commitState, createState, forkState, snapshotState } from "./state.ts";
import type { MemoryState } from "./state.ts";

const memoryTransactionBrand: unique symbol = Symbol("MemoryTransaction");

/** Opaque, instance-bound handle valid only during a memory composition callback. */
export interface MemoryTransaction {
  readonly [memoryTransactionBrand]: true;
}

/**
 * Creates isolated, non-durable, test-only storage without cross-process locking. Writes are serialized
 * within this instance. Composition commits on callback success and rolls back on throw;
 * reads and commands must receive its handle to observe the private working snapshot.
 * Independent writes and compositions queue until the lock is available. Waiting longer
 * than lockTimeoutMs (default 5,000 ms) throws retryable ADAPTER_ERROR / lock_timeout.
 * To avoid waiting on your own composition, inside transaction(fn), pass { transaction }
 * to every call. An unjoined write or nested transaction awaited inside fn times out.
 * The timeout bounds lock acquisition only; it does not cancel an active callback.
 * Events follow booking versions. Writes clamp booking and override update times above
 * the stored timestamp, and metadata/payload JSON permits at most 64 container levels.
 */
export function memoryAdapter(options?: {
  /** Maximum lock wait in milliseconds; a positive integer up to 2,147,483,647. Defaults to 5,000. */
  lockTimeoutMs?: number;
  /**
   * Checks minimum notice, original starts, hold and approval deadlines and claim expiry, as storage does
   * for PostgreSQL. Pass the service's clock (for example `fakeClock()` from
   * `@makerkit/stack-kit/testing`) so both agree. Defaults to the system clock.
   */
  clock?: Clock;
}): BookingAdapter<MemoryTransaction> {
  const lockTimeoutMs = options?.lockTimeoutMs ?? 5_000;
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1 || lockTimeoutMs > 2_147_483_647) {
    throw new BookingError("VALIDATION_FAILED", "Invalid memory lock timeout.", {
      details: { reason: "invalid_input", value: "lockTimeoutMs" },
    });
  }

  const clock = options?.clock ?? systemClock;
  if (!isClock(clock)) {
    throw new BookingError("VALIDATION_FAILED", "Invalid memory adapter clock.", {
      details: { reason: "invalid_clock", value: "clock" },
    });
  }

  let committed = createState();
  const serialize = createMutex(lockTimeoutMs);
  const transactions = new WeakMap<MemoryTransaction, { state: MemoryState; active: boolean }>();

  function transactionState(transaction: MemoryTransaction) {
    const context = transactions.get(transaction);

    if (context === undefined || !context.active) {
      throw new BookingError("VALIDATION_FAILED", "Invalid memory transaction.", {
        details: { reason: "invalid_transaction", value: "transaction" },
      });
    }

    return context;
  }

  function readState(options?: { transaction?: MemoryTransaction }): MemoryState {
    return options?.transaction === undefined
      ? committed
      : transactionState(options.transaction).state;
  }

  return {
    id: "memory",
    contractVersion: 1,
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
    read: createReads(readState, clock),
    blocks: {
      async read(input, options) {
        return readBlocks(readState(options), input);
      },
      async write(command, options) {
        const prepared = prepareBlockCommand(command);
        const transaction = options?.transaction;
        const write = async () =>
          writeBlock(
            readState(transaction === undefined ? undefined : { transaction }),
            prepared,
            readClockMs(clock),
          );
        return transaction === undefined ? serialize(write) : write();
      },
    },
    async checkSchema() {
      return { version: 1 };
    },
    async execute(command, options) {
      // Detach before waiting: caller mutations must not change a queued command.
      const prepared = prepareCommand(command);

      const execute = async () => {
        const context =
          options?.transaction === undefined ? undefined : transactionState(options.transaction);
        const working = forkState(context?.state ?? committed, prepared);

        try {
          const result = dispatch(working, prepared, readClockMs(clock));

          // This is a command-local savepoint, including claims and events (R3).
          if (result.ok) {
            if (context === undefined) committed = commitState(working);
            else context.state = commitState(working);
          }

          return result;
        } catch (error) {
          if (isBookingError(error)) throw error;
          throw adapterError();
        }
      };

      if (options?.transaction !== undefined) return execute();
      return serialize(execute);
    },
    async transaction(fn) {
      return serialize(async () => {
        const transaction: MemoryTransaction = Object.freeze({
          [memoryTransactionBrand]: true as const,
        });
        const context = { state: snapshotState(committed), active: true };
        transactions.set(transaction, context);

        try {
          const output = await fn(transaction);
          committed = context.state;
          return output;
        } finally {
          context.active = false;
        }
      });
    },
  };
}
