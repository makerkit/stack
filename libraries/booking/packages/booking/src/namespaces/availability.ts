import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type {
  BookingErrorCode,
  InstantInput,
  PlainDateString,
  Slot,
  TimeZone,
} from "@makerkit/booking-core";
import {
  createAvailabilityList,
  createRescheduleAvailabilityList,
} from "../services/availability/list.ts";
import { createAvailabilityCheck } from "../services/availability/check.ts";
import type {
  ExternalBusyOptions,
  OperationOptions,
  SchedulingPolicy,
  PlacementOptions,
  StartedBookingOptions,
} from "../options.ts";

import type { UpdateBookingTypeInput } from "./booking-types.ts";

/** Unsaved list-only changes. Use policy.schedule or policy.schedules for draft hours. */
export type AvailabilityDraft = Pick<
  UpdateBookingTypeInput,
  | "durationMinutes"
  | "slotIntervalMinutes"
  | "bufferBeforeMinutes"
  | "bufferAfterMinutes"
  | "minNoticeMinutes"
  | "bookingWindow"
  | "bookingLimits"
  | "requiresConfirmation"
>;

export interface AvailabilitySlot extends Slot {
  /** Largest party that can fit on this start before reserving, when requested. */
  remainingSeats?: number;
}

/** Half-open instant range `[from, to)`. */
export interface InstantRangeInput {
  from: InstantInput;
  to: InstantInput;
}

/** Inclusive local date range in the specified IANA time zone. */
export interface LocalDateRangeInput {
  from: PlainDateString;
  to: PlainDateString;
  timeZone: TimeZone;
}

/** Availability query using exactly one instant range or local date range. */
export type ListAvailabilityInput = {
  includeRemainingSeats?: boolean;
  bookingTypeId: string;
  /** Asserts membership. Collective requires all resources. Round-robin restricts selection to this resource. */
  resourceId?: string;
  /** Seats required on each selected resource, 1 to 32,767. Defaults to one. */
  seats?: number;
  durationMinutes?: number;
} & ({ range: InstantRangeInput; dates?: never } | { dates: LocalDateRangeInput; range?: never });

/** Destination search scoped to the stored booking and exactly one range of starts. */
export type ListRescheduleAvailabilityInput = {
  includeRemainingSeats?: boolean;
  bookingId: string;
  /** Shows destinations on a different collective booking type for the same booking. */
  destinationBookingTypeId?: string;
} & ({ range: InstantRangeInput; dates?: never } | { dates: LocalDateRangeInput; range?: never });

/** Availability check for a proposed booking start and optional duration. */
export interface CheckAvailabilityInput {
  bookingTypeId: string;
  /** Asserts membership. Collective requires all resources. Pins a round-robin host. Required when recording a finished round-robin visit. */
  resourceId?: string;
  startsAt: InstantInput;
  /** Seats required on each selected resource, 1 to 32,767. Defaults to one. */
  seats?: number;
  durationMinutes?: number;
}

/** Tenant-scoped availability operations. */
export interface AvailabilityNamespace<in out Tx, Staff extends boolean = false> {
  /** Lists common slots for collective types and the union of eligible host slots for round-robin types.
   * Resource IDs use UTF-8 byte order. Candidate attempts, schedule expansion and busy ranges each have a per-resource cap equal to the smaller
   * of 100,000 and 200,000 divided by the resource count, rounded down.
   * Enforces elapsed maxRangeDays (default 62), engine budgets and the effective duration after applying the optional client.staff() policy.
   * Throws `VALIDATION_FAILED`, `NOT_FOUND`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  list(
    input: ListAvailabilityInput,
    options?: Staff extends true
      ? OperationOptions<Tx> &
          ExternalBusyOptions & { policy?: SchedulingPolicy; draft?: AvailabilityDraft }
      : OperationOptions<Tx>,
  ): Promise<{ slots: AvailabilitySlot[] }>;
  /** Lists moves for a confirmed booking. Preserves seats and defaults to the booked duration, type and resources. Started bookings require client.staff() and allowStarted.
   * Excludes its own occupancy and quota usage. Pass bookingVersion as expectedVersion to reschedule.
   * Reads do not invoke mutation hooks. A subsequent write rechecks policy, version and availability.
   * Throws `INVALID_TRANSITION`, `NOT_FOUND`, `VALIDATION_FAILED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  listForReschedule(
    input: ListRescheduleAvailabilityInput,
    options?: Staff extends true
      ? OperationOptions<Tx> &
          ExternalBusyOptions &
          StartedBookingOptions & { policy?: SchedulingPolicy }
      : OperationOptions<Tx>,
  ): Promise<{ bookingVersion: number; slots: AvailabilitySlot[] }>;
  /** Checks a start against the same rules and stored conflicts as listing, without reserving it.
   * Expected unavailability returns its rejection code; acceptance returns a null reason.
   * An explicit duration must match the effective duration. Manual placement checks a specific start without listing slots.
   * Malformed input/configuration and infrastructure failures throw, including
   * `VALIDATION_FAILED`, `NOT_FOUND`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  check(
    input: CheckAvailabilityInput,
    options?: Staff extends true ? PlacementOptions<Tx> : OperationOptions<Tx>,
  ): Promise<{ available: boolean; reason: BookingErrorCode | null }>;
}

/** Creates tenant-scoped availability services. */
export function createAvailabilityNamespace<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): AvailabilityNamespace<Tx, true> {
  return {
    list: createAvailabilityList(context, tenantId),
    listForReschedule: createRescheduleAvailabilityList(context, tenantId),
    check: createAvailabilityCheck(context, tenantId),
  };
}
