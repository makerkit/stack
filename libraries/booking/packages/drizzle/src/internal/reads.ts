import type { BookingReads } from "@makerkit/booking/adapter";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { observeJoined } from "./transaction-executor.ts";

/**
 * Forwards reads without changing their inputs or decoded results.
 * Root reads resolve their delegate once per operation. Joined reads never resolve
 * the root delegate; their transaction adapter may reuse an owned composition's
 * tracked executor instead of constructing an untracked one.
 */
export function createReads<Tx extends object>(
  resolveRootReads: () => BookingReads<SqlExecutor>,
  joinedReads: BookingReads<SqlExecutor>,
  adaptTransaction: (transaction: Tx) => SqlExecutor,
): BookingReads<Tx> {
  function forward<Input, Output>(
    select: (
      reads: BookingReads<SqlExecutor>,
    ) => (input: Input, options?: { transaction?: SqlExecutor }) => Promise<Output>,
  ) {
    return async (input: Input, options?: { transaction?: Tx }): Promise<Output> => {
      if (options?.transaction === undefined) {
        return select(resolveRootReads())(input);
      }

      const transaction = adaptTransaction(options.transaction);

      return observeJoined(options.transaction, select(joinedReads)(input, { transaction }));
    };
  }

  return {
    resources: {
      get: forward((reads) => reads.resources.get.bind(reads.resources)),
      list: forward((reads) => reads.resources.list.bind(reads.resources)),
    },
    schedules: {
      get: forward((reads) => reads.schedules.get.bind(reads.schedules)),
      list: forward((reads) => reads.schedules.list.bind(reads.schedules)),
    },
    bookingTypes: {
      get: forward((reads) => reads.bookingTypes.get.bind(reads.bookingTypes)),
      list: forward((reads) => reads.bookingTypes.list.bind(reads.bookingTypes)),
    },
    bookings: {
      get: forward((reads) => reads.bookings.get.bind(reads.bookings)),
      list: forward((reads) => reads.bookings.list.bind(reads.bookings)),
      findBlocking: forward((reads) => reads.bookings.findBlocking.bind(reads.bookings)),
      countForLimits: forward((reads) => reads.bookings.countForLimits!.bind(reads.bookings)),
      listDueHolds: forward((reads) => reads.bookings.listDueHolds!.bind(reads.bookings)),
      listSeries: forward((reads) => reads.bookings.listSeries!.bind(reads.bookings)),
    },
    events: { list: forward((reads) => reads.events.list.bind(reads.events)) },
    idempotency: { find: forward((reads) => reads.idempotency.find.bind(reads.idempotency)) },
  };
}
