import { BOOKING_EVENT_TYPES, isBookingStatus } from "@makerkit/booking";
import { parseTimeZone, toEpochMs } from "@makerkit/booking/adapter";
import type { Allocation, Attendee, Booking, BookingEvent } from "@makerkit/booking";
import type { BlockedRange } from "@makerkit/booking/adapter";
import {
  decodeInteger,
  decodeJsonObject,
  decodeNonDefaultSeatCount,
  decodeNullableString,
  decodeNullableTimestamp,
  decodeRecord,
  decodeString,
  decodeTimestamp,
  rowDecodeFailed,
} from "./scalars.ts";

function decodeAllocation(value: unknown): Allocation {
  const row = decodeRecord(value, "allocation");
  const seats = decodeNonDefaultSeatCount(row.seats, "seats");
  return {
    ...(seats === undefined ? {} : { seats }),
    resourceId: decodeString(row.resource_id, "resource_id"),
    startsAt: decodeTimestamp(row.starts_at, "starts_at"),
    endsAt: decodeTimestamp(row.ends_at, "ends_at"),
    blockedStartsAt: decodeTimestamp(row.blocked_starts_at, "blocked_starts_at"),
    blockedEndsAt: decodeTimestamp(row.blocked_ends_at, "blocked_ends_at"),
  };
}

function decodeAttendee(value: unknown): Attendee {
  const row = decodeRecord(value, "attendee");
  let timeZone: string | null = null;
  if (row.time_zone !== null) {
    try {
      timeZone = parseTimeZone(decodeString(row.time_zone, "time_zone"));
    } catch {
      return rowDecodeFailed("time_zone");
    }
  }

  // DEC004 forbids inventing contact data for legacy nullable columns.
  return {
    name: decodeString(row.name, "name"),
    email: decodeString(row.email, "email"),
    timeZone,
    externalId: decodeNullableString(row.external_id, "external_id"),
    role: decodeString(row.role, "role"),
    metadata: decodeJsonObject(row.metadata, "metadata"),
  };
}

/** Decodes a booking and its ordered, tenant-selected children without exposing storage identities. */
export function decodeBooking(
  value: unknown,
  allocationRows: readonly unknown[],
  attendeeRows: readonly unknown[],
): Booking {
  const row = decodeRecord(value, "booking");
  if (!isBookingStatus(row.status)) return rowDecodeFailed("status");
  const version = decodeInteger(row.version, "version", 1);
  const cancelledAt = decodeNullableTimestamp(row.cancelled_at, "cancelled_at");
  const reason = decodeNullableString(row.cancellation_reason, "cancellation_reason");

  const seriesId = row.series_id;
  const seriesIndex = row.series_index;
  const id = decodeString(row.id, "id");
  const hasSeries = seriesId != null || seriesIndex != null;
  if (
    hasSeries &&
    (typeof seriesId !== "string" ||
      seriesId.length === 0 ||
      typeof seriesIndex !== "number" ||
      !Number.isInteger(seriesIndex) ||
      seriesIndex < 0 ||
      seriesIndex > 51 ||
      (seriesIndex === 0) !== (seriesId === id))
  ) {
    return rowDecodeFailed("series_id");
  }

  return {
    id,
    ...(row.approval_required === true ? { approvalRequired: true } : {}),
    ...(hasSeries ? { seriesId: seriesId as string, seriesIndex: seriesIndex as number } : {}),
    ...(row.hold_expires_at == null
      ? {}
      : { holdExpiresAt: decodeTimestamp(row.hold_expires_at, "hold_expires_at") }),
    tenantId: decodeString(row.tenant_id, "tenant_id"),
    bookingTypeId: decodeString(row.booking_type_id, "booking_type_id"),
    status: row.status,
    startsAt: decodeTimestamp(row.starts_at, "starts_at"),
    endsAt: decodeTimestamp(row.ends_at, "ends_at"),
    allocations: allocationRows.map(decodeAllocation),
    attendees: attendeeRows.map(decodeAttendee),
    metadata: decodeJsonObject(row.metadata, "metadata"),
    version,
    cancellation: cancelledAt === null ? null : { at: cancelledAt, reason },
    createdAt: decodeTimestamp(row.created_at, "created_at"),
    updatedAt: decodeTimestamp(row.updated_at, "updated_at"),
  };
}

/** Decodes a stored buffered range at exact millisecond precision. */
export function decodeBlockedRange(value: unknown): BlockedRange {
  const row = decodeRecord(value, "blocked_range");
  const seats = decodeNonDefaultSeatCount(row.seats, "seats");
  return {
    ...(seats === undefined ? {} : { seats }),
    resourceId: decodeString(row.resource_id, "resource_id"),
    bookingId: decodeString(row.booking_id, "booking_id"),
    startMs: toEpochMs(decodeTimestamp(row.blocked_starts_at, "blocked_starts_at")),
    endMs: toEpochMs(decodeTimestamp(row.blocked_ends_at, "blocked_ends_at")),
  };
}

/** Decodes a known event type and JSON-only payload from an explicitly projected history row. */
export function decodeBookingEvent(value: unknown): BookingEvent {
  const row = decodeRecord(value, "booking_event");
  const type = BOOKING_EVENT_TYPES.find((type) => type === row.type);
  if (type === undefined) return rowDecodeFailed("type");

  if (
    typeof row.sequence !== "number" ||
    !Number.isInteger(row.sequence) ||
    row.sequence < 1 ||
    row.sequence > 2147483647
  ) {
    return rowDecodeFailed("sequence");
  }

  return {
    sequence: row.sequence,
    id: decodeString(row.id, "id"),
    tenantId: decodeString(row.tenant_id, "tenant_id"),
    bookingId: decodeString(row.booking_id, "booking_id"),
    type,
    at: decodeTimestamp(row.occurred_at, "occurred_at"),
    payload: decodeJsonObject(row.payload, "payload"),
  };
}
