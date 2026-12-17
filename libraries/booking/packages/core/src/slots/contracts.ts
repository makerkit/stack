import type {
  ExpandScheduleOptions,
  ScheduleExpansionDefinition,
} from "../availability/expand-schedule.ts";
import type { BookingType, Slot } from "../types/entities.ts";
import type { InstantInput, IntervalMs } from "../types/time.ts";

/** Stored allocation bounds, including the buffers snapshotted when booked. */
export type SlotBlockedRange = IntervalMs;

/** Timed booking rules; an omitted grid interval defaults to the duration. */
export type SlotBookingRules = Pick<
  BookingType,
  | "durationMinutes"
  | "bufferBeforeMinutes"
  | "bufferAfterMinutes"
  | "minNoticeMinutes"
  | "bookingWindow"
> & { slotIntervalMinutes?: number };

/** Authorized single-resource state shared by listing and request validation. */
export interface SlotContextInput {
  schedule: ScheduleExpansionDefinition;
  bookingType: SlotBookingRules;
  resourceIds: readonly string[];
  blocked: readonly SlotBlockedRange[];
  externalBusy?: readonly IntervalMs[];
  now: InstantInput;
}

/** Schedule context and a half-open query restricting candidate starts. */
export interface GenerateSlotsInput extends SlotContextInput {
  range: { from: InstantInput; to: InstantInput };
}

/** Positive safe-integer work budgets; exhaustion never returns partial output. */
export interface GenerateSlotsOptions extends ExpandScheduleOptions {
  /** Maximum candidate attempts before deduplication. Defaults to 100,000. */
  maxCandidates?: number;
  /** Maximum combined blocked and external busy entries. Defaults to 100,000. */
  maxBusyRanges?: number;
}

/** Sorted, distinct UTC slots for exactly one resource. */
export interface GenerateSlotsResult {
  slots: Slot[];
}
