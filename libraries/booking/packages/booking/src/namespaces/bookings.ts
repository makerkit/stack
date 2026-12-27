import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type {
  Booking,
  BookingEvent,
  BookingRecurrence,
  BookingStatus,
  InstantInput,
  JsonObject,
  Page,
  TimeZone,
} from "@makerkit/booking-core";
import { createBookingRead } from "../services/bookings/read.ts";
import { createBookingRecurring } from "../services/bookings/create-recurring.ts";
import { createBookingDecision } from "../services/bookings/decide.ts";
import { createBookingConfirm } from "../services/bookings/confirm.ts";
import { createBookingCreate, createBookingHold } from "../services/bookings/create.ts";
import { createBookingCancel } from "../services/bookings/cancel.ts";
import { createBookingReschedule } from "../services/bookings/reschedule.ts";
import type {
  MutationOptions,
  ExternalBusyOptions,
  OperationOptions,
  PlacementOptions,
  StartedBookingOptions,
} from "../options.ts";
import type { InstantRangeInput } from "./availability.ts";

/** Attendee details supplied when creating a booking. */
export interface AttendeeInput {
  name: string;
  email: string;
  timeZone?: TimeZone;
  externalId?: string;
  role?: string;
  metadata?: JsonObject;
}

/** Booking creation fields with validator input metadata. */
export interface CreateBookingInput<M extends JsonObject> {
  bookingTypeId: string;
  /** Asserts membership. Collective requires all resources. Pins a round-robin host. Required when recording a finished round-robin visit. */
  resourceId?: string;
  startsAt: InstantInput;
  /** Seats required on each selected resource, 1 to 32,767. Defaults to one. */
  seats?: number;
  durationMinutes?: number;
  attendees?: AttendeeInput[];
  metadata?: M;
  idempotencyKey?: string;
}

/** A temporary slot reservation, capped at the booking start and 1..1440 minutes from storage time. */
export interface HoldBookingInput<M extends JsonObject> extends CreateBookingInput<M> {
  ttlMinutes: number;
}

/** Confirmation of a tenant-local timed hold before its storage deadline. */
export interface ConfirmBookingInput {
  id: string;
  idempotencyKey?: string;
}

/** Approves a managed pending reservation before the reserved slot starts. */
export type ApproveBookingInput = ConfirmBookingInput;

/** Rejects a managed pending reservation and records an optional event reason. */
export interface RejectBookingInput extends ApproveBookingInput {
  reason?: string;
}

/** Shared creation fields and an explicit local calendar recurrence. */
export interface CreateRecurringBookingInput<M extends JsonObject> extends CreateBookingInput<M> {
  recurrence: BookingRecurrence;
}

/** All members of an atomically created series, in their original occurrence order. */
export interface RecurringBookingResult<M extends JsonObject> {
  seriesId: string;
  bookings: Booking<M>[];
}

/** Booking lookup fields. */
export interface GetBookingInput {
  id: string;
}

/** Booking filters and cursor pagination. */
export interface ListBookingsInput {
  /** Any matching allocation. Supply 1..100 IDs instead of resourceId. Returns whole bookings. */
  resourceIds?: readonly string[];
  resourceId?: string;
  bookingTypeId?: string;
  status?: BookingStatus;
  range?: InstantRangeInput;
  cursor?: string;
  limit?: number;
}

/** Booking cancellation fields. */
export interface CancelBookingInput {
  id: string;
  reason?: string;
  idempotencyKey?: string;
}

/** Booking rescheduling fields; the booking ID remains stable. */
export interface RescheduleBookingInput {
  id: string;
  /** Transfers to a different collective type without changing the booked duration or seat count. */
  destinationBookingTypeId?: string;
  startsAt: InstantInput;
  idempotencyKey?: string;
}

/** Booking event history lookup fields. */
export interface BookingHistoryInput {
  id: string;
}

/** Tenant-scoped booking operations preserving validator input and output metadata. */
export interface BookingsNamespace<
  in out Tx,
  MIn extends JsonObject,
  MOut extends JsonObject,
  Staff extends boolean = false,
> {
  /** Creates a confirmed or pending booking with snapshotted buffers and ordered attendees. Use client.staff() after authorization for policy or manual placement. Matching active idempotency claims replay the booking in its current state without another event. Throws `VALIDATION_FAILED`, `NOT_FOUND`, `VERSION_CONFLICT`, `INVALID_TRANSITION`, `SLOT_UNAVAILABLE`, `OUTSIDE_AVAILABILITY`, `MIN_NOTICE_VIOLATION`, `OUTSIDE_BOOKING_WINDOW`, `IDEMPOTENCY_KEY_REUSED`, `CONCURRENCY_RETRY_EXHAUSTED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  create(
    input: CreateBookingInput<MIn>,
    options?: Staff extends true ? PlacementOptions<Tx> : OperationOptions<Tx>,
  ): Promise<Booking<MOut>>;
  /** Reserves the selected resources as a timed hold with the usual capacity, quota and availability checks. */
  hold(
    input: HoldBookingInput<MIn>,
    options?: Staff extends true
      ? OperationOptions<Tx> & ExternalBusyOptions
      : OperationOptions<Tx>,
  ): Promise<Booking<MOut>>;
  /** Confirms a held booking strictly before its deadline, preserving allocations and seats. */
  confirm(input: ConfirmBookingInput, options?: MutationOptions<Tx>): Promise<Booking<MOut>>;
  /** Confirms a pending approval before its start, preserving allocations and seats. */
  approve(input: ApproveBookingInput, options?: MutationOptions<Tx>): Promise<Booking<MOut>>;
  /** Rejects a pending approval and releases its allocations and quota usage. */
  reject(input: RejectBookingInput, options?: MutationOptions<Tx>): Promise<Booking<MOut>>;
  /** Creates 2..52 bookings in an owned transaction. Any refused occurrence rolls back the entire series. A concurrent scheduling configuration change can raise `VERSION_CONFLICT`. Caller-owned and bound transactions are unsupported. Idempotent replay returns current member state in original order. */
  createRecurring(
    input: CreateRecurringBookingInput<MIn>,
    options?: Staff extends true
      ? OperationOptions<Tx> & ExternalBusyOptions
      : OperationOptions<Tx>,
  ): Promise<RecurringBookingResult<MOut>>;
  /** Look up a live claim by operation and key. Unknown includes uncommitted and expired requests.
   * Call outside transactions. Authorize the key and returned booking separately. This does not verify a payload. */
  reconcile(
    input: {
      operation:
        | "create"
        | "hold"
        | "confirm"
        | "approve"
        | "reject"
        | "cancel"
        | "reschedule"
        | "createRecurring";
      idempotencyKey: string;
    },
    options?: OperationOptions<Tx>,
  ): Promise<
    { status: "committed"; bookingId: string; seriesBookingIds?: string[] } | { status: "unknown" }
  >;
  /** Gets a tenant-local booking with stored metadata unchanged; throws `NOT_FOUND`, `VALIDATION_FAILED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  get(input: GetBookingInput, options?: OperationOptions<Tx>): Promise<Booking<MOut>>;
  /** Lists bookings ordered by start then ID, using opaque filter-bound cursors. Limits default to 50 and must be integers in 1..100. Ranges select overlapping booked intervals. Stored metadata is returned unchanged. Throws `VALIDATION_FAILED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  list(input?: ListBookingsInput, options?: OperationOptions<Tx>): Promise<Page<Booking<MOut>>>;
  /** Cancels a held, pending or confirmed booking and releases allocations atomically. At or after its start, requires client.staff() and allowStarted. Matching idempotent retries return current state without another event. Throws `INVALID_TRANSITION` (details.reason: "booking_started"), `VERSION_CONFLICT`, `NOT_FOUND`, `VALIDATION_FAILED`, `IDEMPOTENCY_KEY_REUSED`, `CONCURRENCY_RETRY_EXHAUSTED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  cancel(
    input: CancelBookingInput,
    options?: Staff extends true
      ? MutationOptions<Tx> & StartedBookingOptions
      : MutationOptions<Tx>,
  ): Promise<Booking<MOut>>;
  /** Moves the original resources with the booked duration by default. Started bookings require client.staff() and allowStarted. A policy can resize a standalone move within the same type. Pass destinationBookingTypeId to move a standalone confirmed booking to another collective type without approval. The booking ID, duration and seats stay the same. Throws `INVALID_TRANSITION`, `VERSION_CONFLICT`, `NOT_FOUND`, `VALIDATION_FAILED`, `SLOT_UNAVAILABLE`, `OUTSIDE_AVAILABILITY`, `MIN_NOTICE_VIOLATION`, `OUTSIDE_BOOKING_WINDOW`, `IDEMPOTENCY_KEY_REUSED`, `CONCURRENCY_RETRY_EXHAUSTED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  reschedule(
    input: RescheduleBookingInput,
    options?: Staff extends true
      ? MutationOptions<Tx> &
          PlacementOptions<Tx> &
          ({ allowStarted: true } | (StartedBookingOptions & { allowEnded?: false }))
      : MutationOptions<Tx>,
  ): Promise<Booking<MOut>>;
  /** Gets exactly the committed events ordered by timestamp then ID; throws tenant-local `NOT_FOUND`, `VALIDATION_FAILED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  history(
    input: BookingHistoryInput,
    options?: OperationOptions<Tx>,
  ): Promise<{ events: BookingEvent[] }>;
}

/** Creates tenant-scoped booking lifecycle and read services. */
export function createBookingsNamespace<Tx, MIn extends JsonObject, MOut extends JsonObject>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingsNamespace<Tx, MIn, MOut, true> {
  return {
    ...createBookingRead<Tx, MIn, MOut>(context, tenantId),
    create: createBookingCreate<Tx, MIn, MOut>(context, tenantId),
    hold: createBookingHold<Tx, MIn, MOut>(context, tenantId),
    confirm: createBookingConfirm<Tx, MIn, MOut>(context, tenantId),
    approve: createBookingDecision<Tx, MOut>(context, tenantId, "approve"),
    reject: createBookingDecision<Tx, MOut>(context, tenantId, "reject"),
    createRecurring: createBookingRecurring<Tx, MIn, MOut>(context, tenantId),
    cancel: createBookingCancel<Tx, MIn, MOut>(context, tenantId),
    reschedule: createBookingReschedule<Tx, MIn, MOut>(context, tenantId),
  };
}
