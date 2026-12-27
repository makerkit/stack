import type { BookingType, BookingWindow, JsonObject, Page } from "@makerkit/booking-core";
import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import { createBookingTypeCreateRead } from "../services/booking-types/create-read.ts";
import { createBookingTypeUpdate } from "../services/booking-types/update.ts";
import type { MutationOptions, OperationOptions } from "../options.ts";

/** Resource assignment with an optional explicit schedule. */
export interface AssignmentInput {
  resourceId: string;
  scheduleId?: string;
}

/** Booking type creation fields. */
export interface CreateBookingTypeInput {
  id?: string;
  name: string;
  slug?: string;
  /** Positive integer minutes, capped at 527,040 (366 days); exceeding the cap throws `VALIDATION_FAILED` with reason `out_of_range` at path `["durationMinutes"]`. */
  durationMinutes: number;
  slotIntervalMinutes?: number;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  minNoticeMinutes?: number;
  /** Rolling days must be at most 3,660; defaults to 365 days on creation. */
  bookingWindow?: BookingWindow;
  /** Optional positive caps on active bookings per day and Monday-based week, in `timeZone` or UTC. */
  bookingLimits?: NonNullable<BookingType["bookingLimits"]>;
  /** Reserve new slots pending manual approval. Defaults to false. */
  requiresConfirmation?: boolean;
  /** Collective requires every assignment. Round-robin reserves one eligible resource. */
  assignmentStrategy?: "collective" | "round-robin";
  /** Assign 1 to 32 distinct resources. */
  assignments: [AssignmentInput, ...AssignmentInput[]];
  metadata?: JsonObject;
}

/** Booking type lookup fields. */
export interface GetBookingTypeInput {
  id: string;
}

/** Booking type fields to update; null clears the slug. */
export interface UpdateBookingTypeInput {
  id: string;
  name?: string;
  slug?: string | null;
  /** Positive integer minutes, capped at 527,040 (366 days); exceeding the cap throws `VALIDATION_FAILED` with reason `out_of_range` at path `["durationMinutes"]`. */
  durationMinutes?: number;
  slotIntervalMinutes?: number;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
  minNoticeMinutes?: number;
  bookingWindow?: BookingWindow;
  /** Replace the limits, or clear them with null. Omission preserves the current limits. */
  bookingLimits?: NonNullable<BookingType["bookingLimits"]> | null;
  /** Change the approval policy for future reservations only. */
  requiresConfirmation?: boolean;
  /** Collective requires every assignment. Round-robin reserves one eligible resource. */
  assignmentStrategy?: "collective" | "round-robin";
  /** Assign 1 to 32 distinct resources. */
  assignments?: [AssignmentInput, ...AssignmentInput[]];
  metadata?: JsonObject;
}

/** Booking type archive fields. */
export interface ArchiveBookingTypeInput {
  id: string;
}

/** Booking type pagination. */
export interface ListBookingTypesInput {
  cursor?: string;
  limit?: number;
}

/** IDs and slugs are limited to 255 UTF-8 bytes. Tenant-scoped booking type operations. */
export interface BookingTypesNamespace<in out Tx> {
  /**
   * Creates a booking type. The default strategy is collective. Defaults to a rolling 365-day
   * window, slot interval equal to duration, zero buffers/notice and empty metadata.
   * Duration is capped at 366 days. Duplicate IDs throw `VALIDATION_FAILED/entity_exists`.
   * An assignment without a `scheduleId` needs its resource's default schedule, checked again
   * inside the write; otherwise throws `VALIDATION_FAILED/schedule_required`.
   */
  create(input: CreateBookingTypeInput, options?: OperationOptions<Tx>): Promise<BookingType>;
  /** Gets a booking type; throws `NOT_FOUND` if absent. */
  get(input: GetBookingTypeInput, options?: OperationOptions<Tx>): Promise<BookingType>;
  /**
   * Updates supplied fields only; null clears the slug. Existing allocations retain
   * snapshotted blocked bounds after buffer edits. Throws `VERSION_CONFLICT` on a competing edit,
   * and `VALIDATION_FAILED/schedule_required` like create while the type is active.
   */
  update(input: UpdateBookingTypeInput, options?: MutationOptions<Tx>): Promise<BookingType>;
  /** Archives a booking type (already archived entities are returned unchanged) without rewriting bookings; throws `NOT_FOUND` if absent or `VERSION_CONFLICT` on a competing edit. */
  archive(input: ArchiveBookingTypeInput, options?: MutationOptions<Tx>): Promise<BookingType>;
  /** Lists booking types with pagination. */
  list(input?: ListBookingTypesInput, options?: OperationOptions<Tx>): Promise<Page<BookingType>>;
}

/** Creates tenant-scoped booking type services. */
export function createBookingTypesNamespace<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): BookingTypesNamespace<Tx> {
  return {
    ...createBookingTypeCreateRead(context, tenantId),
    ...createBookingTypeUpdate(context, tenantId),
  };
}
