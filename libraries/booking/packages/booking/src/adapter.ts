import type {
  Allocation,
  Booking,
  BookingCancellation,
  BookingEvent,
  BookingStatus,
  BookingType,
  DateOverride,
  Instant,
  Interval,
  IntervalMs,
  Page,
  Resource,
  Schedule,
  TimeZone,
} from "@makerkit/booking-core";

import type { ResourceBlock } from "./namespaces/blocks.ts";

export type BlockCommand = {
  tenantId: string;
  idempotency: CommandIdempotency | null;
} & (
  | { type: "block.create"; block: ResourceBlock }
  | { type: "block.reschedule"; block: Pick<ResourceBlock, "id" | "startsAt" | "endsAt"> }
  | { type: "block.cancel"; id: string }
);

export type BlockResult =
  | { ok: true; block: ResourceBlock }
  | CommandFailure
  | { ok: false; reason: "idempotency_clock_skew" };

export interface BlockQuery {
  tenantId: string;
  resourceIds: string[];
  range: Interval;
  limit: number;
  after?: { startsAt: Instant; id: string };
  includeReason: boolean;
}

/** Read active overlaps in (startsAt, bytewise id) order. Serialize writes with booking admissions.
 * Implementing this extension requires enforcing blocks on all writes and admission.gapMinutes. */
export interface BlockStore<Tx> {
  read(input: BlockQuery, options?: { transaction?: Tx }): Promise<{ blocks: ResourceBlock[] }>;
  write(command: BlockCommand, options?: { transaction?: Tx }): Promise<BlockResult>;
}

export type { IntervalMs } from "@makerkit/booking-core";
// Canonical parsers adapters use to decode stored values into the public output formats.
export {
  fromEpochMs,
  parseInstant,
  parseInterval,
  parsePlainDate,
  parseTimeZone,
  toEpochMs,
} from "@makerkit/booking-core";

/** Half-open blocked resource range in epoch milliseconds, attributed to a booking. */
export interface BlockedRange {
  /** Active seats on this buffered allocation. Omission means one. */
  seats?: number;
  resourceId: string;
  bookingId: string;
  startMs: number;
  endMs: number;
}

/** Tenant-scoped idempotency claim with a UTC `Z` expiry instant with milliseconds. */
export interface IdempotencyRecord {
  scope: string;
  key: string;
  requestHash: string;
  bookingId: string | null;
  /** Present on resource closure claims, which have no booking ID. */
  blockId?: string;
  expiresAt: Instant;
}

/**
 * Asynchronous domain reads scoped to the required tenantId (R5).
 * Pass the same transaction to reads and commands to observe uncommitted writes.
 */
export interface BookingReads<in out Tx = never> {
  resources: {
    get(
      input: { tenantId: string; id: string },
      options?: { transaction?: Tx },
    ): Promise<Resource | null>;
    list(
      input: {
        tenantId: string;
        kind?: string;
        cursor?: string;
        limit: number;
      },
      options?: { transaction?: Tx },
    ): Promise<Page<Resource>>;
  };
  schedules: {
    get(
      input: { tenantId: string; id: string },
      options?: { transaction?: Tx },
    ): Promise<Schedule | null>;
    list(
      input: {
        tenantId: string;
        resourceId?: string;
        shared?: boolean;
        cursor?: string;
        limit: number;
      },
      options?: { transaction?: Tx },
    ): Promise<Page<Schedule>>;
  };
  bookingTypes: {
    get(
      input: { tenantId: string; id: string },
      options?: { transaction?: Tx },
    ): Promise<BookingType | null>;
    list(
      input: { tenantId: string; cursor?: string; limit: number },
      options?: { transaction?: Tx },
    ): Promise<Page<BookingType>>;
  };
  bookings: {
    get(
      input: { tenantId: string; id: string },
      options?: { transaction?: Tx },
    ): Promise<Booking | null>;
    list(
      input: {
        tenantId: string;
        resourceId?: string;
        resourceIds?: string[];
        bookingTypeId?: string;
        status?: BookingStatus;
        range?: Interval;
        cursor?: string;
        limit: number;
      },
      options?: { transaction?: Tx },
    ): Promise<Page<Booking>>;
    /** Select at most 100 currently held timed bookings whose deadline is at or before trusted storage time. Order by deadline then bytewise ID. */
    listDueHolds?(
      input: { tenantId: string; limit: number },
      options?: { transaction?: Tx },
    ): Promise<{ holds: { id: string; version: number }[] }>;
    /** Read current members of one tenant-local recurring series ordered by immutable index. Returns at most 52 bookings. */
    listSeries?(
      input: { tenantId: string; seriesId: string },
      options?: { transaction?: Tx },
    ): Promise<{ bookings: Booking[] }>;
    /** Count active bookings of this type overlapping each unbuffered half-open period, preserving input order. A hold past its deadline is not active. A call accepts up to 512 periods. */
    countForLimits?(
      input: {
        tenantId: string;
        bookingTypeId: string;
        periods: IntervalMs[];
        excludeBookingId?: string;
      },
      options?: { transaction?: Tx },
    ): Promise<{ counts: number[] }>;
    /** Return overlapping active allocations within the tenant, including shared occupancy and its seat count. A hold past its deadline is not active, even before its expiry is recorded. */
    findBlocking(
      input: {
        tenantId: string;
        resourceIds: string[];
        range: IntervalMs;
        /** Optional positive safe integer. Bounded readers reject overflow with busy_ranges_too_large. */
        maxPerResource?: number;
      },
      options?: { transaction?: Tx },
    ): Promise<{ blocked: BlockedRange[] }>;
  };
  events: {
    list(
      input: { tenantId: string; bookingId: string },
      options?: { transaction?: Tx },
    ): Promise<{ events: BookingEvent[] }>;
  };
  idempotency: {
    find(
      input: {
        tenantId: string;
        scope: string;
        key: string;
      },
      options?: { transaction?: Tx },
    ): Promise<IdempotencyRecord | null>;
  };
}

/** Idempotency claim computed by the service and checked atomically within the command (R4). */
export interface CommandIdempotency {
  scope: string;
  key: string;
  requestHash: string;
  expiresAt: Instant;
}

/** Recheck these type, resource and schedule versions atomically before writing a new slot.
 * Honor an existing idempotency replay first. Return version_mismatch if the configuration changed.
 */
interface BookingAdmission {
  /** Transient, once-per-pair spacing. Never persist it on an allocation. */
  gapMinutes?: number;
  bookingTypeVersion: number;
  /** Last instant at which minimum notice is met, inclusive. */
  noticeThrough?: Instant;
  /** Last occurrence of an atomic series. Flush deferred events before the final deadline check. */
  completeSeries?: true;
  resources: {
    resourceId: string;
    resourceVersion: number;
    scheduleId: string;
    scheduleVersion: number;
  }[];
}

/**
 * Calendar periods of a booking type whose limits name a time zone. The service resolves
 * them, because storage has no dependable zone data. Storage owns the caps and the count.
 */
export interface BookingLimitPeriods {
  /** The zone the periods were resolved in. Storage returns `version_mismatch` unless it is the stored one. */
  timeZone: TimeZone;
  /**
   * For each limited unit, ascending periods that meet end to start and together cover the
   * booking's unbuffered window. At most 512.
   */
  periods: { unit: "day" | "week"; startsAt: Instant; endsAt: Instant }[];
}

/**
 * Fully computed, tenant-scoped atomic write (ADR-0015).
 * New command types arrive in minor versions; adapters must reject unknown types by
 * throwing `BookingError("ADAPTER_ERROR", ...)`.
 */
export type BookingCommand =
  | {
      type: "booking.create";
      admission?: BookingAdmission;
      /** Required exactly when the booking type's limits name a time zone. */
      limitPeriods?: BookingLimitPeriods;
      tenantId: string;
      idempotency: CommandIdempotency | null;
      /** Create a timed held booking using storage time and a TTL in 1..1440 minutes. */
      holdTtlMinutes?: number;
      /** Requests a pending booking and checks the resolved approval policy at storage. */
      requestApproval?: true;
      booking: Booking;
      /** Sequence is assigned by storage from the booking version after the write. */
      event: Omit<BookingEvent, "sequence">;
    }
  | {
      /** Selects and reserves one eligible candidate, normally advancing the type cursor atomically. */
      type: "booking.createRoundRobin";
      /** A finished visit with exactly one named host. Preserve the rotation in the same atomic write. */
      preserveRotation?: true;
      admission?: BookingAdmission;
      limitPeriods?: BookingLimitPeriods;
      tenantId: string;
      expectedBookingTypeVersion: number;
      idempotency: CommandIdempotency | null;
      /** Allocations carry the eligible candidates. Storage persists only the winning allocation. */
      /** Create a timed held booking using storage time and a TTL in 1..1440 minutes. */
      holdTtlMinutes?: number;
      requestApproval?: true;
      booking: Booking;
      event: Omit<BookingEvent, "sequence">;
    }
  | {
      type: "booking.reschedule";
      /** Refuse at or after this original start, checked after any idempotency replay. */
      originalStartsAt?: Instant;
      admission?: BookingAdmission;
      /** Periods of the destination type when its limits name a time zone. */
      limitPeriods?: BookingLimitPeriods;
      /** Atomically changes the type and allocations under the destination version. */
      transfer?: { bookingTypeId: string; expectedVersion: number };
      tenantId: string;
      idempotency: CommandIdempotency | null;
      bookingId: string;
      expectedVersion: number;
      startsAt: Instant;
      endsAt: Instant;
      allocations: Allocation[];
      /** Sequence is assigned by storage from the booking version after the write. */
      event: Omit<BookingEvent, "sequence">;
    }
  | {
      type: "booking.setStatus";
      /** Cancellation must precede this original start. Rejections can occur later. */
      originalStartsAt?: Instant;
      /** Compare held state and deadline under the booking lock before changing status. */
      holdAction?: "confirm" | "expire";
      /** Decides a managed pending reservation under the booking lock. */
      approvalAction?: "approve" | "reject";
      tenantId: string;
      idempotency: CommandIdempotency | null;
      bookingId: string;
      expectedVersion: number;
      status: BookingStatus;
      blocking: boolean;
      cancellation: BookingCancellation | null;
      /** Sequence is assigned by storage from the booking version after the write. */
      event: Omit<BookingEvent, "sequence">;
    }
  | {
      /**
       * Clearing a default schedule that an active booking type uses through an assignment
       * without its own schedule returns `conflict`, checked under the resource's write lock.
       */
      type: "resource.upsert";
      tenantId: string;
      /** `version` is assigned by the adapter (1 on insert, +1 per update). */
      resource: Omit<Resource, "version">;
      /**
       * Zero requires the tenant-local ID to be absent (insert-only).
       * Positive values require an existing row with that version.
       * Existing insert-only targets and stale updates return `version_mismatch`;
       * missing positive-version targets return `not_found`. Omit for an unguarded upsert.
       */
      expectedVersion?: number;
    }
  | {
      type: "schedule.upsert";
      tenantId: string;
      /** `version` is assigned by the adapter (1 on insert, +1 per update). */
      schedule: Omit<Schedule, "version">;
      /**
       * Zero requires the tenant-local ID to be absent (insert-only).
       * Positive values require an existing row with that version.
       * Existing insert-only targets and stale updates return `version_mismatch`;
       * missing positive-version targets return `not_found`. Omit for an unguarded upsert.
       */
      expectedVersion?: number;
      /** Set this tenant's resource default in the same atomic command. */
      defaultForResourceId?: string;
      /** Operation instant for the resource update; required with `defaultForResourceId`. */
      resourceUpdatedAt?: Instant;
    }
  | {
      type: "schedule.delete";
      tenantId: string;
      scheduleId: string;
      /** Compare the positive version under the delete lock. A stale read returns version_mismatch. */
      expectedVersion?: number;
    }
  | {
      type: "schedule.setOverrides";
      /** Operation instant; storage clamps it above the previous update time. */
      updatedAt: Instant;
      tenantId: string;
      scheduleId: string;
      /** Replace submitted dates only; empty intervals close a day. Other dates are retained. */
      overrides: DateOverride[];
      /**
       * Positive version required for a guarded update; zero is invalid.
       * Stale versions return `version_mismatch`, missing schedules return `not_found`.
       * Every successful command increments the version and stamps the operation instant (at least the stored update time plus 1 ms).
       */
      expectedVersion?: number;
    }
  | {
      /**
       * An active booking type whose assignment has no schedule of its own on a resource without
       * a default schedule returns `conflict`. So does assigning an archived resource.
       * Recheck both after concurrent updates to the resource commit.
       */
      type: "bookingType.upsert";
      /** Explicitly clear both limits. Omission of both this flag and the limits preserves them. */
      clearBookingLimits?: true;
      tenantId: string;
      /** `version` is assigned by the adapter (1 on insert, +1 per update). */
      bookingType: Omit<BookingType, "version">;
      /**
       * Zero requires the tenant-local ID to be absent (insert-only).
       * Positive values require an existing row with that version.
       * Existing insert-only targets and stale updates return `version_mismatch`;
       * missing positive-version targets return `not_found`. Omit for an unguarded upsert.
       */
      expectedVersion?: number;
    }
  | { type: "idempotency.purgeExpired"; tenantId: string; before: Instant };

/**
 * Command types supported by v1; new types arrive in minor versions.
 * Adapters must reject unknown types by throwing `BookingError("ADAPTER_ERROR", ...)`.
 */
export const BOOKING_COMMAND_TYPES = [
  "booking.create",
  "booking.createRoundRobin",
  "booking.reschedule",
  "booking.setStatus",
  "resource.upsert",
  "schedule.upsert",
  "schedule.delete",
  "schedule.setOverrides",
  "bookingType.upsert",
  "idempotency.purgeExpired",
] as const;

/**
 * GROWABLE: new command types arrive in minor versions; adapters must reject unknown
 * types by throwing `BookingError("ADAPTER_ERROR", ...)` in a default branch.
 */
export type BookingCommandType = BookingCommand["type"];

/** Successful atomic command, including replay status, nullable booking ID and affected count. */
export interface CommandSuccess {
  ok: true;
  replayed: boolean;
  bookingId: string | null;
  affected: number;
}

/** GROWABLE: minor releases may add failure reasons; consumers need a default branch. */
export const COMMAND_FAILURE_REASONS = [
  "conflict",
  "version_mismatch",
  "idempotency_mismatch",
  "not_found",
  /** A booking type already uses this tenant-local slug. */
  "slug_taken",
  /** The destination overlaps a UTC quota period that already contains its maximum active bookings. */
  "booking_limit_reached",
  "hold_expired",
  "hold_not_due",
  "hold_invalid_state",
  "approval_policy_changed",
  "approval_invalid_state",
  "approval_hold_unsupported",
  "approval_expired",
  "booking_started",
  "min_notice",
] as const;

/** GROWABLE (DEC008): minor releases may add reasons; consumers need a default branch. */
export type CommandFailureReason = (typeof COMMAND_FAILURE_REASONS)[number];

/** Expected command failure returned as a value; reason is growable, so keep a default branch. */
export interface CommandFailure {
  ok: false;
  reason: CommandFailureReason;
}

/**
 * Expected outcomes are values (DEC006); failure reasons are growable (DEC008).
 * Caller errors throw `BookingError("VALIDATION_FAILED", ...)` with
 * `details: { reason, value }`, including `invalid_text`, `invalid_cursor`,
 * `transaction_unsupported`, and `invalid_transaction`. Definite transaction
 * aborts may throw `CONCURRENCY_RETRY_EXHAUSTED`; unexpected persistence failures
 * throw `ADAPTER_ERROR`. Application callback errors propagate unchanged.
 */
export type CommandResult = CommandSuccess | CommandFailure;

/**
 * Domain-level adapter contract v1 (ADR-0009 and ADR-0015).
 *
 * R1: atomically exclude overlapping active allocations on exclusive resources.
 * Adapters advertising capacity must keep the peak active seat count within each
 * shared resource’s capacity throughout its buffered interval. Conflicts are tenant-local.
 * R2: reactivating a booking rechecks exclusion or seat capacity on every allocation.
 * R3: commands are atomic; joined transactions use a savepoint so failures roll back
 * only the command's writes.
 * R4: idempotency is checked inside the command, linearizably per key; concurrent
 * twins yield one booking and replays.
 * R5: every query is tenant-scoped.
 * R6: instants round-trip at millisecond precision.
 *
 * Expected outcomes return CommandResult. Caller errors throw
 * `BookingError("VALIDATION_FAILED", ...)` with `details: { reason, value }`,
 * including `invalid_text`, `invalid_cursor`, `transaction_unsupported`, and
 * `invalid_transaction`. Definite aborts requiring a whole-transaction retry throw
 * `CONCURRENCY_RETRY_EXHAUSTED`. Unexpected persistence failures and unknown
 * commands throw `ADAPTER_ERROR`; minor versions may add commands.
 * Tx is never when joining a caller transaction is unsupported.
 */
export interface BookingAdapter<in out Tx = never> {
  readonly id: string;
  readonly contractVersion: 1;
  /** Optional adapter extension for resource closures and atomic gap checks. */
  readonly blocks?: BlockStore<Tx>;
  readonly capabilities: {
    /** Supports round-robin configuration and atomic, replay-safe host selection. */
    readonly roundRobin?: true;
    /** Supports preserveRotation on a pinned historical round-robin create. */
    readonly historicalRoundRobin?: true;
    readonly bookingTransfers?: true;
    /** Can filter booking roots by any of several allocated resources before pagination. */
    readonly multiResourceList?: true;
    /** Supports shared seat occupancy and atomic peak-capacity checks. */
    readonly capacity?: true;
    /** Supports period counts and atomic type-scoped daily and weekly admission limits. */
    readonly bookingLimits?: true;
    /** Stores a limit time zone and counts against the calendar periods a booking command carries. */
    readonly bookingLimitTimeZones?: true;
    /** Supports owned transactions, stable series membership on create, and ordered series reads. */
    readonly recurringBookings?: true;
    /**
     * Supports storage-timed hold creation, confirmation, cancellation and explicit bounded
     * expiry. A hold reserves capacity and counts toward limits only until its deadline.
     */
    readonly holds?: true;
    readonly approvals?: true;
    readonly joinTransaction: [Tx] extends [never] ? false : true;
  };
  readonly read: BookingReads<Tx>;
  execute(command: BookingCommand, options?: { transaction?: Tx }): Promise<CommandResult>;
  /**
   * Optional transaction owner for service composition; absent means
   * VALIDATION_FAILED with reason `transaction_unsupported`.
   * Pass the handle to every participating read and command and await all work.
   * Joined calls are serialized per handle; using it after callback settlement
   * throws VALIDATION_FAILED with reason `invalid_transaction`.
   * Callback application errors propagate unchanged after rollback. Session errors
   * are sanitized, and a caught query failure outside a savepoint prevents commit.
   * The recurring service can defer events until the final admission check. Its
   * callback must only create the series and must not read or modify those events.
   */
  transaction?<T>(
    fn: (tx: Tx) => Promise<T>,
    options?: { readonly deferRecurringEvents?: true },
  ): Promise<T>;
  checkSchema(): Promise<{ version: number }>;
}

/** Extract the caller-owned transaction type; never means joining is unsupported. */
export type AdapterTransaction<A> = A extends BookingAdapter<infer Tx> ? Tx : never;

/** Current major adapter contract version, declared by every adapter implementation. */
export const ADAPTER_CONTRACT_VERSION = 1 as const;

export { normalizeResourceIds, resourceFilter } from "./internal/resource-filter.ts";
