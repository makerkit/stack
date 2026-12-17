import type { Booking, BookingType, Resource, Schedule } from "@makerkit/booking";
import type { BookingAdapter, BookingCommand, CommandResult } from "@makerkit/booking/adapter";

/** All fixtures sit on one fixed Monday; there are no relative "today" dates. */
export const BASE = "2030-01-07T09:00:00.000Z";
export const BASE_MS = Date.parse(BASE);
const STAMP = "2030-01-01T00:00:00.123Z";
const NEVER_EXPIRES = "9999-01-01T00:00:00.000Z";

export type Create = Extract<BookingCommand, { type: "booking.create" }>;
export type Reschedule = Extract<BookingCommand, { type: "booking.reschedule" }>;
export type SetStatus = Extract<BookingCommand, { type: "booking.setStatus" }>;

/** The instant `minutes` after BASE, as a UTC `Z` string with milliseconds. */
export function at(minutes: number): string {
  return new Date(BASE_MS + minutes * 60_000).toISOString();
}

/** The shared schedule that seedTenant makes every resource's default. */
export const DEFAULT_SCHEDULE_ID = "hours";

export function scheduleCommand(tenantId: string, id: string): BookingCommand {
  const schedule: Omit<Schedule, "version"> = {
    id,
    tenantId,
    name: "Hours",
    resourceId: null,
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    overrides: [],
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  return { type: "schedule.upsert", tenantId, schedule };
}

export function resourceCommand(
  tenantId: string,
  id: string,
  defaultScheduleId: string | null = null,
): BookingCommand {
  const resource: Omit<Resource, "version"> = {
    id,
    tenantId,
    kind: "person",
    name: `Host ${id}`,
    defaultScheduleId,
    metadata: {},
    archivedAt: null,
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  return { type: "resource.upsert", tenantId, resource };
}

export function bookingTypeCommand(
  tenantId: string,
  id: string,
  resourceIds: string[],
): Extract<BookingCommand, { type: "bookingType.upsert" }> {
  const bookingType: Omit<BookingType, "version"> = {
    id,
    tenantId,
    name: "Visit",
    slug: null,
    durationMinutes: 30,
    slotIntervalMinutes: 30,
    bufferBeforeMinutes: 0,
    bufferAfterMinutes: 0,
    minNoticeMinutes: 0,
    bookingWindow: { kind: "rolling", days: 365 },
    assignments: resourceIds.map((resourceId) => ({ resourceId, scheduleId: null })),
    metadata: {},
    archivedAt: null,
    createdAt: STAMP,
    updatedAt: STAMP,
  };
  return { type: "bookingType.upsert", tenantId, bookingType };
}

export function claim(key: string, requestHash = `hash:${key}`, scope = "create") {
  return { scope, key, requestHash, expiresAt: NEVER_EXPIRES };
}

export interface CreateOptions {
  /** Defaults to ["r0"]. */
  resources?: string[];
  /** Minutes after BASE. Defaults to 0 to 30. */
  start?: number;
  end?: number;
  bufferBefore?: number;
  bufferAfter?: number;
  key?: string;
  hash?: string;
  bookingTypeId?: string;
}

/** A booking.create whose blocked range is the booked range widened by the buffers. */
export function createCommand(tenantId: string, id: string, options: CreateOptions = {}): Create {
  const resources = options.resources ?? ["r0"];
  const start = options.start ?? 0;
  const end = options.end ?? 30;
  const bufferBefore = options.bufferBefore ?? 0;
  const bufferAfter = options.bufferAfter ?? 0;

  const booking: Booking = {
    id,
    tenantId,
    bookingTypeId: options.bookingTypeId ?? "bt",
    status: "confirmed",
    startsAt: at(start),
    endsAt: at(end),
    allocations: resources.map((resourceId) => ({
      resourceId,
      startsAt: at(start),
      endsAt: at(end),
      blockedStartsAt: at(start - bufferBefore),
      blockedEndsAt: at(end + bufferAfter),
    })),
    attendees: [
      {
        name: "Guest",
        email: "guest@example.test",
        timeZone: null,
        externalId: null,
        role: "attendee",
        metadata: {},
      },
    ],
    metadata: {},
    version: 1,
    cancellation: null,
    createdAt: STAMP,
    updatedAt: STAMP,
  };

  return {
    type: "booking.create",
    tenantId,
    idempotency:
      options.key === undefined ? null : claim(options.key, options.hash ?? `hash:${options.key}`),
    booking,
    event: {
      id: `${id}:created`,
      tenantId,
      bookingId: id,
      type: "created",
      at: STAMP,
      payload: {},
    },
  };
}

export interface RescheduleOptions {
  resources?: string[];
  bufferBefore?: number;
  bufferAfter?: number;
  key?: string;
  hash?: string;
}

export function rescheduleCommand(
  tenantId: string,
  id: string,
  expectedVersion: number,
  start: number,
  end: number,
  options: RescheduleOptions = {},
): Reschedule {
  const resources = options.resources ?? ["r0"];
  const bufferBefore = options.bufferBefore ?? 0;
  const bufferAfter = options.bufferAfter ?? 0;
  const eventId = `${id}:moved:${expectedVersion}:${start}:${options.key ?? ""}`;

  return {
    type: "booking.reschedule",
    tenantId,
    idempotency:
      options.key === undefined ? null : claim(options.key, options.hash ?? `hash:${options.key}`),
    bookingId: id,
    expectedVersion,
    startsAt: at(start),
    endsAt: at(end),
    allocations: resources.map((resourceId) => ({
      resourceId,
      startsAt: at(start),
      endsAt: at(end),
      blockedStartsAt: at(start - bufferBefore),
      blockedEndsAt: at(end + bufferAfter),
    })),
    event: {
      id: eventId,
      tenantId,
      bookingId: id,
      type: "rescheduled",
      at: STAMP,
      payload: {},
    },
  };
}

export function statusCommand(
  tenantId: string,
  id: string,
  expectedVersion: number,
  status: "cancelled" | "confirmed",
  key?: string,
): SetStatus {
  return {
    type: "booking.setStatus",
    tenantId,
    bookingId: id,
    expectedVersion,
    idempotency: key === undefined ? null : claim(key),
    status,
    blocking: status === "confirmed",
    cancellation: status === "cancelled" ? { at: STAMP, reason: "Cancelled" } : null,
    event: {
      id: `${id}:${status}:${expectedVersion}:${key ?? ""}`,
      tenantId,
      bookingId: id,
      type: status === "cancelled" ? "cancelled" : "created",
      at: STAMP,
      payload: {},
    },
  };
}

/**
 * Writes resources and one booking type ("bt") assigned to all of them. Its assignments have
 * no schedule of their own, so each resource gets a default schedule first: adapters refuse an
 * active assignment that would have no schedule (`conflict`).
 */
export async function seedTenant<Tx>(
  adapter: BookingAdapter<Tx>,
  tenantId: string,
  resourceIds: string[] = ["r0"],
): Promise<void> {
  await adapter.execute(scheduleCommand(tenantId, DEFAULT_SCHEDULE_ID));
  for (const id of resourceIds) {
    await adapter.execute(resourceCommand(tenantId, id, DEFAULT_SCHEDULE_ID));
  }
  await adapter.execute(bookingTypeCommand(tenantId, "bt", resourceIds));
}

/** A tenant ID that is unique per case and round, so rounds never share state. */
export function tenantFor(label: string, round = 0): string {
  return `${label}-${round}`;
}

/** Short label for a settled result, used to compare outcomes without exact shapes. */
export function describeOutcome(settled: PromiseSettledResult<CommandResult>): string {
  if (settled.status === "rejected") {
    const reason: unknown = settled.reason;
    if (typeof reason === "object" && reason !== null && "code" in reason) {
      return `throw:${String(reason.code)}`;
    }
    return "throw:unknown";
  }
  const result = settled.value;
  if (result.ok) return result.replayed ? "replayed" : "ok";
  return result.reason;
}
