import type { BookingStatus } from "../lifecycle.ts";
import type { Instant, PlainDateString, TimeZone, WallTime, WallTimeInterval } from "./time.ts";

/** JSON-only values, including nested readonly arrays and objects; excludes Date and Temporal. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

/** JSON-only object; applications may add metadata or payload keys. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}

/** Tenant-owned resource with JSON metadata and UTC `Z` timestamps with milliseconds. */
export interface Resource<M extends JsonObject = JsonObject> {
  /** Immutable seat capacity, 1 to 32,767. Omission means one. */
  capacity?: number;
  id: string;
  tenantId: string;
  kind: string;
  name: string;
  defaultScheduleId: string | null;
  metadata: M;
  archivedAt: Instant | null;
  /** Optimistic-concurrency version: starts at 1, increments on every update (pass as `expectedVersion`). */
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
}

/** ISO weekday number: 1 is Monday and 7 is Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/** Weekly half-open wall-clock interval in `HH:MM`; only end may be `24:00`. */
export interface WeeklyRule {
  weekday: Weekday;
  start: WallTime;
  end: WallTime;
}

/** Replaces weekly rules on a `YYYY-MM-DD` date; empty intervals close the whole day. */
export interface DateOverride {
  date: PlainDateString;
  intervals: WallTimeInterval[];
}

/** Tenant-owned schedule in an IANA time zone; null resourceId means shared (ADR-0017). */
export interface Schedule {
  id: string;
  tenantId: string;
  resourceId: string | null;
  name: string;
  timeZone: TimeZone;
  rules: WeeklyRule[];
  overrides: DateOverride[];
  /** Optimistic-concurrency version: starts at 1, increments on every update (pass as `expectedVersion`). */
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
}

/** Rolling booking window measured in integer days. */
export interface RollingBookingWindow {
  kind: "rolling";
  days: number;
}

/** More kinds may be added in minor releases; switch on kind with a default branch. */
export type BookingWindow = RollingBookingWindow;

/** Resource assignment; null scheduleId falls back to the resource's default schedule. */
export interface Assignment {
  resourceId: string;
  scheduleId: string | null;
}

/** Timed booking configuration with integer minute durations and plural resource assignments. */
export interface BookingType<M extends JsonObject = JsonObject> {
  id: string;
  tenantId: string;
  name: string;
  slug: string | null;
  durationMinutes: number;
  slotIntervalMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minNoticeMinutes: number;
  bookingWindow: BookingWindow;
  /**
   * Counts active bookings overlapping each calendar day or Monday-based week, once per booking.
   * Days and weeks are those of `timeZone`; omission means UTC.
   */
  bookingLimits?: { perDay?: number; perWeek?: number; timeZone?: TimeZone };
  /** Creates pending reservations for manual approval. Omission means false. */
  requiresConfirmation?: boolean;
  /** Omission means collective. Round-robin bookings allocate one eligible resource. */
  assignmentStrategy?: "collective" | "round-robin";
  assignments: Assignment[];
  metadata: M;
  archivedAt: Instant | null;
  /** Optimistic-concurrency version: starts at 1, increments on every update (pass as `expectedVersion`). */
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
}

/** Half-open booked and buffered resource ranges, using UTC `Z` instants with milliseconds. */
export interface Allocation {
  /** Seats reserved for the buffered interval. Omission means one. */
  seats?: number;
  resourceId: string;
  startsAt: Instant;
  endsAt: Instant;
  blockedStartsAt: Instant;
  blockedEndsAt: Instant;
}

/** Attendee with JSON metadata, nullable IANA time zone and application-defined role. */
export interface Attendee<M extends JsonObject = JsonObject> {
  name: string;
  email: string;
  timeZone: TimeZone | null;
  externalId: string | null;
  role: string | null;
  metadata: M;
}

/** Cancellation recorded at a UTC `Z` instant with milliseconds, with a nullable reason. */
export interface BookingCancellation {
  at: Instant;
  reason: string | null;
}

/** Reservation output with plural allocations and attendees; required fields also support stays (ADR-0018). */
export interface Booking<M extends JsonObject = JsonObject> {
  /** Storage-assigned UTC deadline retained across confirmation and expiry. Omitted for untimed bookings. */
  holdExpiresAt?: Instant;
  /** This reservation entered the manual approval lifecycle at creation. */
  approvalRequired?: true;
  /** Stable first booking ID of a recurring series, paired with seriesIndex. */
  seriesId?: string;
  /** Original zero-based position in the recurring series, preserved across lifecycle changes. */
  seriesIndex?: number;
  id: string;
  tenantId: string;
  bookingTypeId: string;
  status: BookingStatus;
  startsAt: Instant;
  endsAt: Instant;
  allocations: Allocation[];
  attendees: Attendee[];
  metadata: M;
  version: number;
  cancellation: BookingCancellation | null;
  createdAt: Instant;
  updatedAt: Instant;
}

/** GROWABLE: minor releases may add event types; consumers need a default branch. */
export const BOOKING_EVENT_TYPES = [
  "created",
  "rescheduled",
  "cancelled",
  "confirmed",
  "expired",
  "approved",
  "rejected",
] as const;

/** GROWABLE: new event types may arrive in minor releases; keep a default branch. */
export type BookingEventType = (typeof BOOKING_EVENT_TYPES)[number];

/** Append-only booking history with a JSON payload and UTC `Z` instant with milliseconds. */
export interface BookingEvent {
  /** Booking version after this write; orders the per-booking history. */
  sequence: number;
  id: string;
  tenantId: string;
  bookingId: string;
  type: BookingEventType;
  at: Instant;
  payload: JsonObject;
}

/** Half-open available range using UTC `Z` instants with milliseconds and plural resource IDs. */
export interface Slot {
  startsAt: Instant;
  endsAt: Instant;
  resourceIds: string[];
}

/** Cursor-paginated output; null nextCursor marks the final page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
