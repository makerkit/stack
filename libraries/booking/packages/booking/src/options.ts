import type { InstantInput, Schedule } from "@makerkit/booking-core";

/**
 * Options for joining a caller-owned transaction when the adapter supports it.
 * Non-joining adapters reject runtime handles with `transaction_unsupported`.
 * Handles must belong to the adapter and remain active; a bound client rejects
 * a different explicit handle with `transaction_mismatch`.
 */
export interface OperationOptions<in out Tx = never> {
  transaction?: Tx;
}

/**
 * Booking lifecycle mutation options with optional optimistic concurrency checking.
 * An explicit expectedVersion is included in the idempotency request hash;
 * omission uses the loaded version for the write without adding it to the hash.
 */
export interface MutationOptions<in out Tx = never> extends OperationOptions<Tx> {
  expectedVersion?: number;
}

/** Complete replacement hours. Omitted overrides clear the stored exceptions for this call. */
export type ScheduleInput = Pick<Schedule, "timeZone" | "rules"> & {
  overrides?: Schedule["overrides"];
};

/** Host-supplied rules for one evaluation. A schedule map must cover every candidate resource ID. */
export type SchedulingPolicy = {
  /** Minimum free minutes between buffered bookings, evaluated only for this scheduled call. */
  gapMinutes?: number;
  /** Replaces the type's duration or the booked duration on a move. Limited to 366 days. */
  durationMinutes?: number;
} & (
  | { schedule?: ScheduleInput; schedules?: never }
  | { schedule?: never; schedules: Record<string, ScheduleInput> }
);

/** Trusted free/busy snapshot. Include an array (even if empty) for every candidate. */
export interface ExternalBusyOptions {
  externalBusy?: Readonly<
    Record<string, readonly { startsAt: InstantInput; endsAt: InstantInput }[]>
  >;
}

/** Trusted options for one specific start. Manual placement skips hours, grid, notice and window. */
export type PlacementOptions<Tx = never> = OperationOptions<Tx> &
  ExternalBusyOptions &
  (
    | { placement?: "scheduled"; allowEnded?: never; policy?: SchedulingPolicy }
    | {
        placement: "manual";
        /** Permit a visit that has already ended. A move also requires allowStarted: true. */
        allowEnded?: boolean;
        policy?: {
          durationMinutes?: number;
          gapMinutes?: never;
          schedule?: never;
          schedules?: never;
        };
      }
  );

/** Trusted permission to skip the original start cutoff. Status eligibility still applies. */
export interface StartedBookingOptions {
  allowStarted?: boolean;
}
