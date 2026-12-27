import { gapWindow } from "../internal/gap-window.ts";
import { hasBlock } from "./blocks.ts";
import { nextWriteInstant } from "../internal/clock.ts";
import { visibleValues } from "./staged-map.ts";
import { normalizeBookingLimits } from "../internal/booking-limits.ts";
import { countBookingsByPeriod, coversWindow, hasSaturatedPeriod } from "./booking-limit-counts.ts";
import { saturatedRanges } from "../internal/capacity.ts";
import { compareText } from "../internal/compare-text.ts";
import {
  BOOKING_EVENT_TYPES,
  MAX_BOOKING_DURATION_MINUTES,
  BookingError,
  fromEpochMs,
  isBlockingStatus,
  isBookingError,
  isBookingStatus,
  parseInstant,
  parsePlainDate,
  parseTimeZone,
  parseWallTime,
} from "@makerkit/booking-core";
import type {
  Allocation,
  Booking,
  DateOverride,
  Resource,
  Schedule,
  BookingType,
  WallTimeInterval,
} from "@makerkit/booking-core";
import { BOOKING_COMMAND_TYPES } from "../adapter.ts";
import type {
  BlockCommand,
  BookingCommand,
  BookingLimitPeriods,
  CommandResult,
} from "../adapter.ts";
import { findRanges, insertRange, overlapsRange, removeRange } from "./ranges.ts";
import { adapterError, key } from "./state.ts";
import type { MemoryState } from "./state.ts";
import { boundedPath } from "../internal/validation.ts";

function requireCondition(condition: boolean): asserts condition {
  if (!condition) throw adapterError();
}

function text(value: string): void {
  requireCondition(typeof value === "string" && value.length > 0);
}

function integer(value: number, minimum = 0): void {
  requireCondition(Number.isInteger(value) && value >= minimum && value <= 2147483647);
}

function jsonObject(value: unknown): void {
  requireCondition(typeof value === "object" && value !== null && !Array.isArray(value));
}

type JsonTextTask =
  | { value: unknown; path: (string | number)[]; depth: number }
  | { leave: object };

function commandPath(path: readonly (string | number)[]): string {
  let result = "";
  for (const segment of boundedPath(path)) {
    if (typeof segment === "number") result += `[${segment}]`;
    else result += result.length === 0 ? segment : `.${segment}`;
  }
  return result.slice(0, 1024);
}

function validateText(value: string, path: readonly (string | number)[]): void {
  if (value.includes("\u0000") || /[\uD800-\uDFFF]/u.test(value)) {
    throw new BookingError("VALIDATION_FAILED", "Command contains invalid text.", {
      details: { reason: "invalid_text", value: commandPath(path) },
    });
  }
}

function enqueueJsonTextChildren(
  value: object,
  path: (string | number)[],
  depth: number,
  tasks: JsonTextTask[],
): void {
  for (const [name, item] of Object.entries(value)) {
    validateText(name, path);
    const startsJson = name === "metadata" || name === "payload";
    let childDepth = 0;
    if (depth > 0) childDepth = depth + 1;
    else if (startsJson) childDepth = 1;

    tasks.push({
      value: item,
      path: [...path, Array.isArray(value) ? Number(name) : name],
      depth: childDepth,
    });
  }
}

function validateJsonText(root: unknown): void {
  const tasks: JsonTextTask[] = [{ value: root, path: ["command"], depth: 0 }];
  const ancestors = new Set<object>();
  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if ("leave" in task) {
      ancestors.delete(task.leave);
      continue;
    }
    const { value, path, depth } = task;
    if (typeof value === "string") validateText(value, path);
    if (typeof value !== "object" || value === null) continue;
    requireCondition(!ancestors.has(value));
    if (depth > 64) {
      throw new BookingError("VALIDATION_FAILED", "Metadata exceeds 64 nesting levels.", {
        details: { reason: "metadata_too_deep", value: commandPath(path), path: boundedPath(path) },
      });
    }
    ancestors.add(value);
    tasks.push({ leave: value });
    enqueueJsonTextChildren(value, path, depth, tasks);
  }
}

function normalizeJson(value: unknown): unknown {
  validateJsonText(value);
  // Use the same wire conversion as the PostgreSQL codec, including toJSON,
  // omitted object keys, null array entries and JSON's canonical numeric values.
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function entityTimes(
  entity: {
    tenantId: string;
    id: string;
    createdAt: string;
    updatedAt: string;
    archivedAt?: string | null;
  },
  tenantId: string,
): void {
  requireCondition(entity.tenantId === tenantId);
  text(entity.id);
  entity.createdAt = parseInstant(entity.createdAt);
  entity.updatedAt = parseInstant(entity.updatedAt);
  if (entity.archivedAt != null) entity.archivedAt = parseInstant(entity.archivedAt);
}

function validateIntervals(intervals: WallTimeInterval[]): void {
  requireCondition(Array.isArray(intervals));

  for (const interval of intervals) {
    interval.start = parseWallTime(interval.start);
    interval.end = parseWallTime(interval.end, { allowEndOfDay: true });
    requireCondition(interval.start < interval.end);
  }
}

function validateOverrides(overrides: DateOverride[]): void {
  requireCondition(Array.isArray(overrides));
  const dates = new Set<string>();

  for (const override of overrides) {
    override.date = parsePlainDate(override.date);
    requireCondition(!dates.has(override.date));
    dates.add(override.date);
    validateIntervals(override.intervals);
    override.intervals.sort((a, b) => compareText(a.start, b.start) || compareText(a.end, b.end));
  }

  overrides.sort((a, b) => compareText(a.date, b.date));
}

function validateAllocations(value: {
  startsAt: string;
  endsAt: string;
  allocations: Allocation[];
}): void {
  value.startsAt = parseInstant(value.startsAt);
  value.endsAt = parseInstant(value.endsAt);
  requireCondition(
    value.startsAt < value.endsAt &&
      Array.isArray(value.allocations) &&
      value.allocations.length > 0,
  );
  const resources = new Set<string>();

  const seats = value.allocations[0]?.seats ?? 1;
  integer(seats, 1);
  requireCondition(seats <= 32767);
  for (const allocation of value.allocations) {
    requireCondition(allocation.seats === undefined || allocation.seats === seats);
    requireCondition((allocation.seats ?? 1) === seats);
    text(allocation.resourceId);
    requireCondition(!resources.has(allocation.resourceId));
    resources.add(allocation.resourceId);

    allocation.startsAt = parseInstant(allocation.startsAt);
    allocation.endsAt = parseInstant(allocation.endsAt);
    allocation.blockedStartsAt = parseInstant(allocation.blockedStartsAt);
    allocation.blockedEndsAt = parseInstant(allocation.blockedEndsAt);

    requireCondition(allocation.startsAt === value.startsAt && allocation.endsAt === value.endsAt);
    requireCondition(
      allocation.blockedStartsAt <= value.startsAt && allocation.blockedEndsAt >= value.endsAt,
    );
  }

  value.allocations.sort((a, b) => compareText(a.resourceId, b.resourceId));
}

function validateCancellation(value: Booking["cancellation"]): void {
  if (value === null) return;
  value.at = parseInstant(value.at);
  requireCondition(value.reason === null || typeof value.reason === "string");
}

function validateLimitPeriods(limitPeriods: BookingLimitPeriods): void {
  jsonObject(limitPeriods);
  text(limitPeriods.timeZone);
  const { periods } = limitPeriods;
  requireCondition(Array.isArray(periods) && periods.length >= 1 && periods.length <= 512);

  for (const period of periods) {
    jsonObject(period);
    requireCondition(period.unit === "day" || period.unit === "week");
    period.startsAt = parseInstant(period.startsAt);
    period.endsAt = parseInstant(period.endsAt);
    requireCondition(period.startsAt < period.endsAt);
  }
}

function validateClaim(command: Pick<BlockCommand, "idempotency">): void {
  if (command.idempotency !== null) {
    text(command.idempotency.scope);
    text(command.idempotency.key);
    text(command.idempotency.requestHash);
    requireCondition(Array.from(command.idempotency.key).length <= 255);
    command.idempotency.expiresAt = parseInstant(command.idempotency.expiresAt);
  }
}

/** Raw adapter callers can supply offsets. Always compare canonical UTC bounds under lock. */
export function prepareBlockCommand(input: BlockCommand): BlockCommand {
  try {
    const command = normalizeJson(input) as BlockCommand;
    text(command.tenantId);
    validateClaim(command);
    const scope = command.type.replace("block.", "blocks.");
    requireCondition(command.idempotency === null || command.idempotency.scope === scope);
    if (command.type === "block.cancel") {
      text(command.id);
      return command;
    }
    requireCondition(command.type === "block.create" || command.type === "block.reschedule");
    if (command.type === "block.create") {
      const { block } = command;
      text(block.resourceId);
      requireCondition(block.cancelledAt === null);
      if (block.reason !== null) {
        text(block.reason);
        requireCondition(block.reason.length <= 4000);
      }
    } else {
      const { block } = command;
      requireCondition(!("resourceId" in block || "reason" in block || "cancelledAt" in block));
    }
    const { block } = command;
    text(block.id);
    block.startsAt = parseInstant(block.startsAt);
    if (block.endsAt !== null) {
      block.endsAt = parseInstant(block.endsAt);
      requireCondition(block.endsAt > block.startsAt);
    }
    return command;
  } catch (error) {
    if (isBookingError(error)) throw error;
    throw adapterError();
  }
}

function validateBookingCommand(command: Extract<BookingCommand, { event: unknown }>): void {
  if (command.event.type === "confirmed" || command.event.type === "expired") {
    requireCondition(command.type === "booking.setStatus" && command.holdAction !== undefined);
  }
  if (command.event.type === "approved" || command.event.type === "rejected") {
    requireCondition(command.type === "booking.setStatus" && command.approvalAction !== undefined);
  }
  const bookingId = "booking" in command ? command.booking.id : command.bookingId;
  text(bookingId);
  text(command.event.id);
  requireCondition(
    command.event.tenantId === command.tenantId && command.event.bookingId === bookingId,
  );
  requireCondition(BOOKING_EVENT_TYPES.includes(command.event.type));
  jsonObject(command.event.payload);
  command.event.at = parseInstant(command.event.at);

  validateClaim(command);

  if ("admission" in command && command.admission !== undefined) {
    const { bookingTypeVersion, resources, gapMinutes } = command.admission;
    if (gapMinutes !== undefined) integer(gapMinutes);
    if (command.admission.noticeThrough !== undefined) {
      command.admission.noticeThrough = parseInstant(command.admission.noticeThrough);
    }
    if (command.admission.completeSeries !== undefined) {
      requireCondition(
        command.admission.completeSeries === true &&
          command.admission.noticeThrough !== undefined &&
          "booking" in command &&
          command.booking.seriesId !== undefined,
      );
    }
    integer(bookingTypeVersion, 1);
    const allocations = "booking" in command ? command.booking.allocations : command.allocations;
    const expected = new Set(allocations.map(({ resourceId }) => resourceId));
    requireCondition(Array.isArray(resources) && resources.length === expected.size);
    for (const entry of resources) {
      requireCondition(expected.delete(entry.resourceId));
      integer(entry.resourceVersion, 1);
      text(entry.scheduleId);
      integer(entry.scheduleVersion, 1);
    }
  }
  if ("originalStartsAt" in command)
    command.originalStartsAt = parseInstant(command.originalStartsAt);
  if ("limitPeriods" in command && command.limitPeriods !== undefined) {
    validateLimitPeriods(command.limitPeriods);
  }
  if (command.type === "booking.createRoundRobin") {
    integer(command.expectedBookingTypeVersion, 1);
    requireCondition(
      command.holdTtlMinutes !== undefined ||
        command.requestApproval === true ||
        command.booking.status === "confirmed",
    );
    requireCondition(command.booking.allocations.length <= 32);
    if (command.preserveRotation !== undefined) {
      requireCondition(
        command.preserveRotation === true && command.booking.allocations.length === 1,
      );
    }
  } else if ("expectedVersion" in command) {
    integer(command.expectedVersion, 1);
  }

  if (command.type === "booking.reschedule") {
    validateAllocations(command);
    if (command.transfer !== undefined) {
      text(command.transfer.bookingTypeId);
      integer(command.transfer.expectedVersion, 1);
    }
    return;
  }

  const value = "booking" in command ? command.booking : command;
  requireCondition(isBookingStatus(value.status));
  validateCancellation(value.cancellation);

  if (command.type === "booking.setStatus") {
    requireCondition(command.blocking === isBlockingStatus(command.status));
    if (command.approvalAction !== undefined) {
      requireCondition(
        command.holdAction === undefined &&
          command.cancellation === null &&
          ((command.approvalAction === "approve" &&
            command.status === "confirmed" &&
            command.event.type === "approved") ||
            (command.approvalAction === "reject" &&
              command.status === "rejected" &&
              command.event.type === "rejected")),
      );
    }
    if (command.holdAction !== undefined) {
      requireCondition(
        command.cancellation === null &&
          ((command.holdAction === "confirm" &&
            command.status === "confirmed" &&
            command.event.type === "confirmed") ||
            (command.holdAction === "expire" &&
              command.status === "expired" &&
              command.event.type === "expired")),
      );
    }
    return;
  }

  requireCondition(
    command.booking.holdExpiresAt === undefined && command.booking.approvalRequired === undefined,
  );
  if (command.requestApproval !== undefined) {
    requireCondition(
      command.requestApproval === true &&
        command.holdTtlMinutes === undefined &&
        command.booking.status === "pending" &&
        command.booking.cancellation === null &&
        command.event.type === "created",
    );
  }
  if (command.holdTtlMinutes !== undefined) {
    integer(command.holdTtlMinutes, 1);
    requireCondition(
      command.holdTtlMinutes <= 1440 &&
        command.booking.status === "held" &&
        command.event.type === "created" &&
        command.booking.cancellation === null &&
        command.booking.seriesId === undefined &&
        command.booking.seriesIndex === undefined,
    );
  }
  validateCreatedBooking(command.booking, command.tenantId);
}

function validateCreatedBooking(booking: Booking, tenantId: string): void {
  entityTimes(booking, tenantId);
  integer(booking.version, 1);
  text(booking.bookingTypeId);
  const { seriesId, seriesIndex } = booking;
  if (seriesId !== undefined || seriesIndex !== undefined) {
    requireCondition(typeof seriesId === "string" && typeof seriesIndex === "number");
    text(seriesId);
    integer(seriesIndex, 0);
    requireCondition(seriesIndex <= 51 && (seriesIndex === 0) === (seriesId === booking.id));
  }
  jsonObject(booking.metadata);
  validateAllocations(booking);
  requireCondition(Array.isArray(booking.attendees));

  for (const attendee of booking.attendees) {
    requireCondition(typeof attendee.name === "string" && typeof attendee.email === "string");
    requireCondition(attendee.externalId === null || typeof attendee.externalId === "string");
    requireCondition(attendee.role === null || typeof attendee.role === "string");
    jsonObject(attendee.metadata);
    if (attendee.timeZone !== null) attendee.timeZone = parseTimeZone(attendee.timeZone);
    attendee.role ??= "attendee";
  }
}

type ConfigurationCommand = Extract<
  BookingCommand,
  { type: "resource.upsert" | "schedule.upsert" | "bookingType.upsert" }
>;

/** The resource, schedule or booking type a configuration upsert writes. */
function configurationEntity(command: ConfigurationCommand): Configuration {
  switch (command.type) {
    case "resource.upsert":
      return command.resource;
    case "schedule.upsert":
      return command.schedule;
    case "bookingType.upsert":
      return command.bookingType;
  }
}

function validateConfiguration(
  command: Extract<BookingCommand, { expectedVersion?: number }> & {
    type: "resource.upsert" | "schedule.upsert" | "bookingType.upsert";
  },
): void {
  if ("expectedVersion" in command) integer(command.expectedVersion!);
  const entity = configurationEntity(command);
  entityTimes(entity, command.tenantId);
  requireCondition(typeof entity.name === "string");

  switch (command.type) {
    case "resource.upsert":
      requireCondition(typeof command.resource.kind === "string");
      requireCondition(
        command.resource.defaultScheduleId === null ||
          typeof command.resource.defaultScheduleId === "string",
      );
      requireCondition(command.resource.archivedAt !== undefined);
      if (command.resource.capacity !== undefined) {
        integer(command.resource.capacity, 1);
        requireCondition(command.resource.capacity <= 32767);
      }
      jsonObject(command.resource.metadata);
      break;
    case "schedule.upsert": {
      const schedule = command.schedule;
      requireCondition(schedule.resourceId === null || typeof schedule.resourceId === "string");
      schedule.timeZone = parseTimeZone(schedule.timeZone);
      requireCondition(Array.isArray(schedule.rules));
      requireCondition(Array.isArray(schedule.overrides));
      if ("defaultForResourceId" in command) {
        text(command.defaultForResourceId!);
        text(command.resourceUpdatedAt!);
        command.resourceUpdatedAt = parseInstant(command.resourceUpdatedAt!);
      }
      break;
    }
    case "bookingType.upsert": {
      validateBookingType(command.bookingType);
      break;
    }
  }
}

function validateScheduleChildren(schedule: Omit<Schedule, "version">): void {
  validateIntervals(schedule.rules);
  for (const rule of schedule.rules) {
    requireCondition(Number.isInteger(rule.weekday) && rule.weekday >= 1 && rule.weekday <= 7);
  }
  schedule.rules.sort(
    (a, b) => a.weekday - b.weekday || compareText(a.start, b.start) || compareText(a.end, b.end),
  );
  validateOverrides(schedule.overrides);
}

function validateConfigurationEnvelope(command: ConfigurationCommand): void {
  if (command.expectedVersion !== undefined) integer(command.expectedVersion);
  entityTimes(configurationEntity(command), command.tenantId);

  // PostgreSQL checks assignment identities before taking guarded parent locks.
  if (command.type === "bookingType.upsert") {
    requireCondition(
      command.bookingType.requiresConfirmation === undefined ||
        typeof command.bookingType.requiresConfirmation === "boolean",
    );
    validateAssignmentIdentities(command.bookingType);
    requireCondition(
      command.clearBookingLimits === undefined || command.clearBookingLimits === true,
    );
    requireCondition(
      command.clearBookingLimits !== true || command.bookingType.bookingLimits === undefined,
    );
    try {
      const limits = normalizeBookingLimits(command.bookingType.bookingLimits);
      if (limits !== undefined) command.bookingType.bookingLimits = limits;
    } catch {
      throw adapterError();
    }
  }

  if (command.type === "schedule.upsert") {
    if (command.resourceUpdatedAt !== undefined) {
      command.resourceUpdatedAt = parseInstant(command.resourceUpdatedAt);
    }
    command.schedule.timeZone = parseTimeZone(command.schedule.timeZone);
    for (const override of command.schedule.overrides)
      override.date = parsePlainDate(override.date);
    if (command.defaultForResourceId !== undefined) {
      text(command.defaultForResourceId);
      text(command.resourceUpdatedAt!);
      command.resourceUpdatedAt = parseInstant(command.resourceUpdatedAt!);
    }
  }
}

function validateBookingType(bookingType: Omit<BookingType, "version">): void {
  requireCondition(
    bookingType.assignmentStrategy === undefined ||
      bookingType.assignmentStrategy === "collective" ||
      bookingType.assignmentStrategy === "round-robin",
  );
  integer(bookingType.durationMinutes, 1);
  requireCondition(bookingType.durationMinutes <= MAX_BOOKING_DURATION_MINUTES);
  integer(bookingType.slotIntervalMinutes, 1);
  integer(bookingType.bufferBeforeMinutes);
  integer(bookingType.bufferAfterMinutes);
  // Buffers share the duration cap, matching the SQL command function.
  requireCondition(bookingType.bufferBeforeMinutes <= MAX_BOOKING_DURATION_MINUTES);
  requireCondition(bookingType.bufferAfterMinutes <= MAX_BOOKING_DURATION_MINUTES);
  integer(bookingType.minNoticeMinutes);
  requireCondition(bookingType.slug === null || typeof bookingType.slug === "string");
  requireCondition(bookingType.archivedAt !== undefined);
  jsonObject(bookingType.metadata);
  requireCondition(bookingType.bookingWindow.kind === "rolling");
  const days = bookingType.bookingWindow.days;
  requireCondition(Number.isInteger(days) && days >= 0 && days <= 3660);
  validateAssignmentIdentities(bookingType);
  for (const assignment of bookingType.assignments) {
    requireCondition(assignment.scheduleId === null || typeof assignment.scheduleId === "string");
  }
  bookingType.assignments.sort((a, b) => compareText(a.resourceId, b.resourceId));
}

function validateAssignmentIdentities(bookingType: Omit<BookingType, "version">): void {
  requireCondition(Array.isArray(bookingType.assignments));
  const resources = new Set<string>();

  for (const assignment of bookingType.assignments) {
    text(assignment.resourceId);
    requireCondition(!resources.has(assignment.resourceId));
    resources.add(assignment.resourceId);
  }
}

/** Detaches and validates a command before it enters the write queue. */
export function prepareCommand(input: BookingCommand): BookingCommand {
  try {
    const command = normalizeJson(input) as BookingCommand;
    requireCondition(BOOKING_COMMAND_TYPES.includes(command.type));
    text(command.tenantId);
    requireCondition(
      !("holdTtlMinutes" in command) ||
        command.type === "booking.create" ||
        command.type === "booking.createRoundRobin",
    );
    requireCondition(!("holdAction" in command) || command.type === "booking.setStatus");
    requireCondition(!("approvalAction" in command) || command.type === "booking.setStatus");
    requireCondition(
      !("requestApproval" in command) ||
        command.type === "booking.create" ||
        command.type === "booking.createRoundRobin",
    );

    switch (command.type) {
      case "booking.create":
      case "booking.createRoundRobin":
      case "booking.reschedule":
      case "booking.setStatus":
        validateBookingCommand(command);
        break;
      case "resource.upsert":
      case "schedule.upsert":
      case "bookingType.upsert":
        validateConfigurationEnvelope(command);
        break;
      case "schedule.delete":
        text(command.scheduleId);
        if ("expectedVersion" in command) integer(command.expectedVersion, 1);
        break;
      case "schedule.setOverrides":
        command.updatedAt = parseInstant(command.updatedAt);
        text(command.scheduleId);
        if (command.expectedVersion !== undefined) integer(command.expectedVersion, 1);
        for (const override of command.overrides) override.date = parsePlainDate(override.date);
        break;
      case "idempotency.purgeExpired":
        command.before = parseInstant(command.before);
        break;
    }

    return command;
  } catch (error) {
    if (isBookingError(error)) throw error;
    throw adapterError();
  }
}

function success(bookingId: string | null = null, affected = 1, replayed = false): CommandResult {
  return { ok: true, replayed, bookingId, affected };
}

function versionFailure(
  current: { version: number } | undefined,
  expected: number | undefined,
): CommandResult | undefined {
  if (expected === undefined) return undefined;
  if (expected === 0)
    return current === undefined ? undefined : { ok: false, reason: "version_mismatch" };
  if (current === undefined) return { ok: false, reason: "not_found" };
  if (current.version !== expected) return { ok: false, reason: "version_mismatch" };
  return undefined;
}

function upsert<T extends Resource | Schedule | BookingType>(
  store: Map<string, T>,
  entity: Configuration,
  expected: number | undefined,
): CommandResult {
  const identity = key(entity.tenantId, entity.id);
  const current = store.get(identity);
  const failure = versionFailure(current, expected);
  if (failure !== undefined) return failure;

  const version = (current?.version ?? 0) + 1;
  integer(version, 1);
  store.set(identity, {
    ...cleanConfiguration(entity),
    version,
    createdAt: current?.createdAt ?? entity.createdAt,
  } as T);
  return success();
}

function requireReference(store: Map<string, unknown>, tenantId: string, id: string | null): void {
  if (id !== null && !store.has(key(tenantId, id))) throw adapterError("driver_error");
}

function expandedAllocation(allocation: Allocation, gapMinutes: number): Allocation {
  if (!gapMinutes) return allocation;
  const { startMs, endMs } = gapWindow(
    {
      startMs: Date.parse(allocation.blockedStartsAt),
      endMs: Date.parse(allocation.blockedEndsAt),
    },
    gapMinutes * 60_000,
  );
  return {
    ...allocation,
    blockedStartsAt: fromEpochMs(startMs),
    blockedEndsAt: fromEpochMs(endMs),
  };
}

function hasConflict(state: MemoryState, candidate: Booking, gapMinutes?: number): boolean {
  return candidate.allocations.some((allocation) => {
    const identity = key(candidate.tenantId, allocation.resourceId);
    const capacity = state.resources.get(identity)?.capacity ?? 1;
    const seats = allocation.seats ?? 1;
    if (seats > capacity) return true;
    if (!isBlockingStatus(candidate.status)) return false;
    if (
      hasBlock(
        state,
        candidate.tenantId,
        allocation.resourceId,
        allocation.blockedStartsAt,
        allocation.blockedEndsAt,
      )
    )
      return true;
    if (gapMinutes !== undefined) requireCondition(capacity === 1);
    if (capacity === 1) {
      const expanded = expandedAllocation(allocation, gapMinutes ?? 0);
      return overlapsRange(
        state.blockingRanges.get(identity),
        expanded.blockedStartsAt,
        expanded.blockedEndsAt,
        candidate.id,
      );
    }

    const startMs = Date.parse(allocation.blockedStartsAt);
    const endMs = Date.parse(allocation.blockedEndsAt);
    const overlapping = [...(state.sharedRanges.get(identity)?.values() ?? [])].filter(
      (range) => range.bookingId !== candidate.id && range.startMs < endMs && range.endMs > startMs,
    );
    return saturatedRanges(overlapping, capacity, seats).length > 0;
  });
}

function updateSharedRange(
  state: MemoryState,
  identity: string,
  bookingId: string,
  allocation: Allocation | undefined,
): void {
  const claims = new Map(state.sharedRanges.get(identity));
  if (allocation === undefined) {
    claims.delete(bookingId);
  } else {
    const seats = allocation.seats ?? 1;
    claims.set(bookingId, {
      resourceId: allocation.resourceId,
      bookingId,
      startMs: Date.parse(allocation.blockedStartsAt),
      endMs: Date.parse(allocation.blockedEndsAt),
      ...(seats === 1 ? {} : { seats }),
    });
  }
  state.sharedRanges.set(identity, claims);
}

function updateBlockingRanges(
  state: MemoryState,
  previous: Booking | undefined,
  booking: Booking,
): void {
  if (previous !== undefined && isBlockingStatus(previous.status)) {
    for (const allocation of previous.allocations) {
      const identity = key(previous.tenantId, allocation.resourceId);
      if ((state.resources.get(identity)?.capacity ?? 1) > 1) {
        updateSharedRange(state, identity, previous.id, undefined);
      } else {
        const root = state.blockingRanges.get(identity);
        state.blockingRanges.set(
          identity,
          removeRange(root, allocation.blockedStartsAt, previous.id),
        );
      }
    }
  }
  if (!isBlockingStatus(booking.status)) return;
  for (const allocation of booking.allocations) {
    const identity = key(booking.tenantId, allocation.resourceId);
    if ((state.resources.get(identity)?.capacity ?? 1) > 1) {
      updateSharedRange(state, identity, booking.id, allocation);
      continue;
    }
    const root = state.blockingRanges.get(identity);
    state.blockingRanges.set(
      identity,
      insertRange(root, {
        start: allocation.blockedStartsAt,
        end: allocation.blockedEndsAt,
        bookingId: booking.id,
        height: 1,
        left: undefined,
        right: undefined,
      }),
    );
  }
}

/**
 * A hold reserves capacity until its deadline. Drop the ranges of overdue holds that the
 * candidate overlaps, as PostgreSQL releases their exclusion claims under the resource lock.
 * The hold keeps its status until the expiry sweep records the expiry.
 */
function releaseOverdueHolds(
  state: MemoryState,
  candidate: Booking,
  now: number,
  gapMinutes = 0,
): void {
  const holds = state.activeHolds.get(candidate.tenantId);
  if (holds === undefined) return;

  const overdue = (bookingId: string): boolean => {
    const deadline = holds.get(bookingId);
    return bookingId !== candidate.id && deadline !== undefined && Date.parse(deadline) <= now;
  };

  for (const allocation of candidate.allocations) {
    const identity = key(candidate.tenantId, allocation.resourceId);
    releaseExclusiveRanges(state, identity, expandedAllocation(allocation, gapMinutes), overdue);
    releaseSharedRanges(state, identity, allocation, overdue);
  }
}

function releaseExclusiveRanges(
  state: MemoryState,
  identity: string,
  allocation: Allocation,
  overdue: (bookingId: string) => boolean,
): void {
  let root = state.blockingRanges.get(identity);
  const released = [
    ...findRanges(root, allocation.blockedStartsAt, allocation.blockedEndsAt),
  ].filter((range) => overdue(range.bookingId));
  if (released.length === 0) return;

  for (const range of released) root = removeRange(root, range.start, range.bookingId);
  state.blockingRanges.set(identity, root);
}

function releaseSharedRanges(
  state: MemoryState,
  identity: string,
  allocation: Allocation,
  overdue: (bookingId: string) => boolean,
): void {
  const claims = state.sharedRanges.get(identity);
  if (claims === undefined) return;

  const startMs = Date.parse(allocation.blockedStartsAt);
  const endMs = Date.parse(allocation.blockedEndsAt);
  const kept = new Map(claims);
  for (const claim of claims.values()) {
    const overlaps = claim.startMs < endMs && claim.endMs > startMs;
    if (overlaps && overdue(claim.bookingId)) kept.delete(claim.bookingId);
  }
  if (kept.size !== claims.size) state.sharedRanges.set(identity, kept);
}

function laterInstant(left: string, right: string): string {
  return left > right ? left : right;
}

function writeBooking(
  state: MemoryState,
  command: Exclude<
    Extract<BookingCommand, { event: unknown }>,
    { type: "booking.createRoundRobin" }
  >,
  now: number,
): CommandResult {
  const tenantId = command.tenantId;
  const bookingId = command.type === "booking.create" ? command.booking.id : command.bookingId;
  const identity = key(tenantId, bookingId);
  const current = state.bookings.get(identity);
  let booking: Booking;

  if (command.type === "booking.create") {
    if (current !== undefined) throw adapterError("driver_error");
    booking = command.booking;
    const requiresApproval =
      state.bookingTypes.get(key(tenantId, booking.bookingTypeId))?.requiresConfirmation === true;

    if (requiresApproval) booking = { ...booking, approvalRequired: true };
    if (command.holdTtlMinutes !== undefined) {
      const start = Date.parse(booking.startsAt);
      booking = {
        ...booking,
        holdExpiresAt: fromEpochMs(Math.min(start, now + command.holdTtlMinutes * 60_000)),
      };
    }
    requireReference(state.bookingTypes, tenantId, booking.bookingTypeId);
  } else {
    if (current === undefined) return { ok: false, reason: "not_found" };
    const approvalAction =
      command.type === "booking.setStatus" ? command.approvalAction : undefined;
    if (approvalAction !== undefined) {
      if (current.approvalRequired !== true || current.status !== "pending") {
        return { ok: false, reason: "approval_invalid_state" };
      }
      if (approvalAction === "approve" && now >= Date.parse(current.startsAt)) {
        return { ok: false, reason: "approval_expired" };
      }
    } else if (
      current.approvalRequired === true &&
      !(
        (command.type === "booking.setStatus" &&
          command.status === "cancelled" &&
          (current.status === "pending" || current.status === "confirmed")) ||
        (command.type === "booking.reschedule" && current.status === "confirmed")
      )
    ) {
      return { ok: false, reason: "approval_invalid_state" };
    }
    const holdAction = command.type === "booking.setStatus" ? command.holdAction : undefined;
    if (holdAction !== undefined) {
      if (current.status !== "held" || current.holdExpiresAt === undefined) {
        return { ok: false, reason: "hold_invalid_state" };
      }
      const due = now >= Date.parse(current.holdExpiresAt);
      if (holdAction === "confirm" && due) return { ok: false, reason: "hold_expired" };
      if (holdAction === "expire" && !due) return { ok: false, reason: "hold_not_due" };
    } else if (current.holdExpiresAt !== undefined) {
      // Cancelling releases a hold. Once confirmed, the booking moves and cancels as usual.
      const cancelling = command.type === "booking.setStatus" && command.status === "cancelled";
      const moving = command.type === "booking.reschedule";
      const allowed =
        current.status === "held"
          ? cancelling
          : current.status === "confirmed" && (cancelling || moving);
      if (!allowed) return { ok: false, reason: "hold_invalid_state" };
    }
    integer(current.version + 1, 1);
    booking = {
      ...current,
      version: current.version + 1,
      updatedAt: nextWriteInstant(command.event.at, current.updatedAt),
    };

    if (command.type === "booking.reschedule" && command.transfer !== undefined) {
      const destination = state.bookingTypes.get(key(tenantId, command.transfer.bookingTypeId));
      if (destination === undefined) return { ok: false, reason: "not_found" };
      if (
        destination.version !== command.transfer.expectedVersion ||
        destination.archivedAt !== null ||
        destination.assignmentStrategy === "round-robin" ||
        destination.requiresConfirmation === true
      ) {
        return { ok: false, reason: "version_mismatch" };
      }
      const roster = new Set(destination.assignments.map(({ resourceId }) => resourceId));
      const seats = current.allocations[0]?.seats ?? 1;
      requireCondition(
        current.status === "confirmed" &&
          current.seriesId === undefined &&
          current.bookingTypeId !== destination.id &&
          Date.parse(command.endsAt) - Date.parse(command.startsAt) ===
            Date.parse(current.endsAt) - Date.parse(current.startsAt) &&
          roster.size === command.allocations.length &&
          command.allocations.every(
            (allocation) => roster.has(allocation.resourceId) && (allocation.seats ?? 1) === seats,
          ),
      );
      booking = {
        ...booking,
        bookingTypeId: destination.id,
        startsAt: command.startsAt,
        endsAt: command.endsAt,
        allocations: command.allocations,
      };
    } else if (command.type === "booking.reschedule") {
      const resources = new Map(
        current.allocations.map(({ resourceId, seats }) => [resourceId, seats ?? 1]),
      );
      requireCondition(
        resources.size === command.allocations.length &&
          command.allocations.every(
            ({ resourceId, seats }) => resources.get(resourceId) === (seats ?? 1),
          ),
      );
      booking = {
        ...booking,
        startsAt: command.startsAt,
        endsAt: command.endsAt,
        allocations: command.allocations,
      };
    } else {
      booking = { ...booking, status: command.status, cancellation: command.cancellation };
    }
  }

  if (
    current !== undefined &&
    command.type !== "booking.create" &&
    isBlockingStatus(booking.status) &&
    (command.type === "booking.reschedule" || !isBlockingStatus(current.status))
  ) {
    const limitPeriods = command.type === "booking.reschedule" ? command.limitPeriods : undefined;
    const reason = limitRefusal(state, booking, now, limitPeriods, booking.id);
    if (reason !== undefined) return { ok: false, reason };
  }

  if (command.type === "booking.create" && booking.seriesId !== undefined) {
    const anchor = state.bookings.get(key(tenantId, booking.seriesId));
    if (booking.seriesIndex !== 0) {
      requireCondition(
        anchor?.seriesIndex === 0 &&
          anchor.seriesId === booking.seriesId &&
          anchor.bookingTypeId === booking.bookingTypeId,
      );
    }

    const seriesKey = key(tenantId, booking.seriesId);
    const members = new Map(state.seriesMembers.get(seriesKey));
    if (members.has(booking.seriesIndex!)) throw adapterError("driver_error");
    members.set(booking.seriesIndex!, booking.id);
    state.seriesMembers.set(seriesKey, members);
  }

  if (command.type === "booking.create") {
    booking = {
      ...booking,
      updatedAt: laterInstant(laterInstant(booking.createdAt, booking.updatedAt), command.event.at),
    };
  }
  if (command.type !== "booking.reschedule" && booking.cancellation !== null) {
    booking = {
      ...booking,
      cancellation: {
        ...booking.cancellation,
        at: laterInstant(booking.cancellation.at, booking.updatedAt),
      },
    };
  }

  const gapMinutes = "admission" in command ? command.admission?.gapMinutes : undefined;
  if (isBlockingStatus(booking.status)) releaseOverdueHolds(state, booking, now, gapMinutes);

  for (const allocation of booking.allocations) {
    requireReference(state.resources, tenantId, allocation.resourceId);
    if (hasConflict(state, { ...booking, allocations: [allocation] }, gapMinutes)) {
      return { ok: false, reason: "conflict" };
    }
  }

  updateBlockingRanges(state, current, booking);
  if (
    booking.holdExpiresAt !== undefined &&
    (booking.status === "held" || current?.status === "held")
  ) {
    const holds = new Map(state.activeHolds.get(tenantId));
    if (booking.status === "held") holds.set(bookingId, booking.holdExpiresAt);
    else holds.delete(bookingId);
    if (holds.size === 0) state.activeHolds.delete(tenantId);
    else state.activeHolds.set(tenantId, holds);
  }
  state.bookings.set(identity, cleanBooking(booking));
  const eventKey = key(tenantId, command.event.id);
  if (state.events.has(eventKey)) throw adapterError("driver_error");
  state.events.set(eventKey, {
    ...fields(command.event, ["id", "tenantId", "bookingId", "type", "payload"]),
    at: booking.updatedAt,
    sequence: booking.version,
  });
  return success(bookingId);
}

/**
 * Refuses a blocking write that would exceed its type's limits. Limits without a time zone
 * count UTC days and weeks. Limits with one count the calendar periods the command carries,
 * which must have been resolved in the stored zone.
 */
function limitRefusal(
  state: MemoryState,
  booking: Pick<Booking, "tenantId" | "bookingTypeId" | "startsAt" | "endsAt">,
  now: number,
  limitPeriods: BookingLimitPeriods | undefined,
  excludeBookingId?: string,
): "booking_limit_reached" | "version_mismatch" | undefined {
  const { tenantId, bookingTypeId } = booking;
  const limits = state.bookingTypes.get(key(tenantId, bookingTypeId))?.bookingLimits;
  // The command was computed against limits that have since changed zone or been removed.
  if (limitPeriods?.timeZone !== limits?.timeZone) return "version_mismatch";
  if (limits === undefined) return undefined;

  const window = { startMs: Date.parse(booking.startsAt), endMs: Date.parse(booking.endsAt) };
  if (limitPeriods === undefined) {
    const saturated = hasSaturatedPeriod(
      visibleValues(state.bookings),
      tenantId,
      bookingTypeId,
      window,
      limits,
      now,
      excludeBookingId,
    );
    return saturated ? "booking_limit_reached" : undefined;
  }

  for (const [unit, limit] of [
    ["day", limits.perDay],
    ["week", limits.perWeek],
  ] as const) {
    if (limit === undefined) continue;

    const periods = limitPeriods.periods
      .filter((period) => period.unit === unit)
      .map(({ startsAt, endsAt }) => ({
        startMs: Date.parse(startsAt),
        endMs: Date.parse(endsAt),
      }));
    // No periods for a limited unit: that limit was added after the command was computed.
    if (periods.length === 0) return "version_mismatch";
    requireCondition(coversWindow(periods, window));

    const counts = countBookingsByPeriod(
      visibleValues(state.bookings),
      tenantId,
      bookingTypeId,
      periods,
      now,
      excludeBookingId,
    );
    if (counts.some((count) => count >= limit)) return "booking_limit_reached";
  }
  return undefined;
}

function executeBooking(
  state: MemoryState,
  command: Extract<BookingCommand, { event: unknown }>,
  now: number,
): CommandResult {
  const claim = command.idempotency;
  const bookingId = "booking" in command ? command.booking.id : command.bookingId;

  if (claim !== null) {
    if (Date.parse(claim.expiresAt) <= now) {
      throw new BookingError("VALIDATION_FAILED", "Idempotency expiry must follow command time.", {
        details: { reason: "idempotency_clock_skew", value: "command.idempotency.expiresAt" },
      });
    }
    const existing = state.claims.get(key(command.tenantId, claim.scope, claim.key));

    if (existing !== undefined && Date.parse(existing.expiresAt) > now) {
      if (existing.hashVersion !== 1) throw adapterError("idempotency_hash_version_unsupported");
      if (existing.requestHash !== claim.requestHash)
        return { ok: false, reason: "idempotency_mismatch" };
      if (
        existing.bookingId === null ||
        !state.bookings.has(key(command.tenantId, existing.bookingId))
      )
        throw adapterError("idempotency_state_invalid");
      return success(existing.bookingId, 0, true);
    }

    state.claims.set(key(command.tenantId, claim.scope, claim.key), {
      ...fields(claim, ["scope", "key", "requestHash", "expiresAt"]),
      hashVersion: 1,
      bookingId,
    });
  }

  if (command.type === "booking.reschedule" || command.type === "booking.setStatus") {
    const current = state.bookings.get(key(command.tenantId, bookingId));
    if (current === undefined) return { ok: false, reason: "not_found" };
    if (current.version !== command.expectedVersion)
      return { ok: false, reason: "version_mismatch" };
    if (command.originalStartsAt !== undefined && now >= Date.parse(command.originalStartsAt)) {
      return { ok: false, reason: "booking_started" };
    }
  }
  if ("booking" in command) {
    const requiresApproval =
      state.bookingTypes.get(key(command.tenantId, command.booking.bookingTypeId))
        ?.requiresConfirmation === true;
    if (requiresApproval && command.holdTtlMinutes !== undefined) {
      return { ok: false, reason: "approval_hold_unsupported" };
    }
    if (requiresApproval !== (command.requestApproval === true)) {
      return { ok: false, reason: "approval_policy_changed" };
    }
    // A missed decision window is more specific than a missed notice cutoff.
    if (now >= Date.parse(command.booking.startsAt)) {
      if (requiresApproval) return { ok: false, reason: "approval_expired" };
      if (command.holdTtlMinutes !== undefined) return { ok: false, reason: "hold_expired" };
    }
  }
  if (
    "admission" in command &&
    command.admission?.noticeThrough !== undefined &&
    now > Date.parse(command.admission.noticeThrough)
  ) {
    return { ok: false, reason: "min_notice" };
  }
  if ("admission" in command && command.admission !== undefined) {
    const typeId =
      "booking" in command
        ? command.booking.bookingTypeId
        : (command.transfer?.bookingTypeId ??
          state.bookings.get(key(command.tenantId, bookingId))?.bookingTypeId);
    const type =
      typeId === undefined ? undefined : state.bookingTypes.get(key(command.tenantId, typeId));
    if (type?.version !== command.admission.bookingTypeVersion || type.archivedAt !== null)
      return { ok: false, reason: "version_mismatch" };
    for (const entry of command.admission.resources) {
      const resource = state.resources.get(key(command.tenantId, entry.resourceId));
      const schedule = state.schedules.get(key(command.tenantId, entry.scheduleId));
      if (
        resource?.version !== entry.resourceVersion ||
        resource.archivedAt !== null ||
        schedule?.version !== entry.scheduleVersion
      )
        return { ok: false, reason: "version_mismatch" };
    }
  }

  if (command.type === "booking.createRoundRobin")
    return writeRoundRobinBooking(state, command, now);
  if (command.type === "booking.create") {
    const bookingType = state.bookingTypes.get(
      key(command.tenantId, command.booking.bookingTypeId),
    );
    if (bookingType?.assignmentStrategy === "round-robin") {
      return { ok: false, reason: "version_mismatch" };
    }
    if (isBlockingStatus(command.booking.status)) {
      const reason = limitRefusal(state, command.booking, now, command.limitPeriods);
      if (reason !== undefined) return { ok: false, reason };
    }
  }
  return writeBooking(state, command, now);
}

function writeRoundRobinBooking(
  state: MemoryState,
  command: Extract<BookingCommand, { type: "booking.createRoundRobin" }>,
  now: number,
): CommandResult {
  const booking = command.booking;
  const identity = key(command.tenantId, booking.bookingTypeId);
  const bookingType = state.bookingTypes.get(identity);
  if (
    bookingType?.assignmentStrategy !== "round-robin" ||
    bookingType.archivedAt !== null ||
    bookingType.version !== command.expectedBookingTypeVersion
  ) {
    return { ok: false, reason: "version_mismatch" };
  }

  const roster = new Set(bookingType.assignments.map(({ resourceId }) => resourceId));
  requireCondition(booking.allocations.every(({ resourceId }) => roster.has(resourceId)));
  const reason = limitRefusal(state, booking, now, command.limitPeriods);
  if (reason !== undefined) return { ok: false, reason };

  const gapMinutes = command.admission?.gapMinutes;
  releaseOverdueHolds(state, booking, now, gapMinutes);
  const available = booking.allocations.filter((allocation) => {
    requireReference(state.resources, command.tenantId, allocation.resourceId);
    return !hasConflict(state, { ...booking, allocations: [allocation] }, gapMinutes);
  });
  const last = state.roundRobinCursors.get(identity);
  const next =
    last === undefined
      ? available[0]
      : (available.find(({ resourceId }) => compareText(resourceId, last) > 0) ?? available[0]);
  if (next === undefined) return { ok: false, reason: "conflict" };

  const result = writeBooking(
    state,
    {
      type: "booking.create",
      tenantId: command.tenantId,
      booking: { ...booking, allocations: [next] },
      ...(command.holdTtlMinutes === undefined ? {} : { holdTtlMinutes: command.holdTtlMinutes }),
      ...(command.requestApproval === true ? { requestApproval: true } : {}),
      event: command.event,
      idempotency: command.idempotency,
    },
    now,
  );
  if (result.ok && !command.preserveRotation)
    state.roundRobinCursors.set(identity, next.resourceId);
  return result;
}

function upsertSchedule(
  state: MemoryState,
  command: Extract<BookingCommand, { type: "schedule.upsert" }>,
): CommandResult {
  const tenantId = command.tenantId;
  const failure = versionFailure(
    state.schedules.get(key(tenantId, command.schedule.id)),
    command.expectedVersion === 0 ? undefined : command.expectedVersion,
  );
  if (failure !== undefined) return failure;
  validateConfiguration(command);
  const insertFailure = versionFailure(
    state.schedules.get(key(tenantId, command.schedule.id)),
    command.expectedVersion,
  );
  if (insertFailure !== undefined) return insertFailure;
  requireReference(state.resources, tenantId, command.schedule.resourceId);

  if (
    command.defaultForResourceId !== undefined &&
    !state.resources.has(key(tenantId, command.defaultForResourceId))
  ) {
    return { ok: false, reason: "not_found" };
  }
  validateScheduleChildren(command.schedule);
  const previous = state.schedules.get(key(tenantId, command.schedule.id));
  const schedule =
    previous === undefined
      ? command.schedule
      : {
          ...command.schedule,
          updatedAt: nextWriteInstant(command.schedule.updatedAt, previous.updatedAt),
        };
  const result = upsert(state.schedules, schedule, command.expectedVersion);

  if (command.defaultForResourceId !== undefined) {
    const identity = key(tenantId, command.defaultForResourceId);
    const resource = state.resources.get(identity);
    if (resource === undefined) return { ok: false, reason: "not_found" };
    integer(resource.version + 1, 1);
    state.resources.set(identity, {
      ...resource,
      defaultScheduleId: command.schedule.id,
      version: resource.version + 1,
      updatedAt: command.resourceUpdatedAt!,
    });
  }

  return result;
}

/** Whether an active booking type uses the resource's default through a schedule-less assignment. */
function dependsOnDefaultSchedule(
  state: MemoryState,
  tenantId: string,
  resourceId: string,
): boolean {
  return [...state.bookingTypes.values()].some(
    (bookingType) =>
      bookingType.tenantId === tenantId &&
      bookingType.archivedAt === null &&
      bookingType.assignments.some(
        (assignment) => assignment.resourceId === resourceId && assignment.scheduleId === null,
      ),
  );
}

/** Whether a schedule-less assignment names an existing resource that has no default schedule. */
function reliesOnMissingDefault(
  state: MemoryState,
  tenantId: string,
  bookingType: Pick<BookingType, "assignments">,
): boolean {
  return bookingType.assignments.some(
    (assignment) =>
      assignment.scheduleId === null &&
      state.resources.get(key(tenantId, assignment.resourceId))?.defaultScheduleId === null,
  );
}

function upsertBookingType(
  state: MemoryState,
  command: Extract<BookingCommand, { type: "bookingType.upsert" }>,
): CommandResult {
  const tenantId = command.tenantId;
  const failure = versionFailure(
    state.bookingTypes.get(key(tenantId, command.bookingType.id)),
    command.expectedVersion === 0 ? undefined : command.expectedVersion,
  );
  if (failure !== undefined) return failure;
  validateConfiguration(command);

  // PostgreSQL reaches the slug's unique index only when it inserts or updates the row,
  // so an insert-only collision (expectedVersion 0) must win over a taken slug.
  const existing = state.bookingTypes.get(key(tenantId, command.bookingType.id));
  if (command.expectedVersion === 0 && existing !== undefined) {
    return { ok: false, reason: "version_mismatch" };
  }

  if (command.bookingType.slug !== null) {
    const duplicate = [...state.bookingTypes.values()].some(
      (other) =>
        other.tenantId === tenantId &&
        other.id !== command.bookingType.id &&
        other.slug === command.bookingType.slug,
    );
    if (duplicate) return { ok: false, reason: "slug_taken" };
  }
  const bookingLimits =
    command.clearBookingLimits === true
      ? undefined
      : (command.bookingType.bookingLimits ?? existing?.bookingLimits);
  const strategy = command.bookingType.assignmentStrategy ?? existing?.assignmentStrategy;
  const requiresConfirmation =
    command.bookingType.requiresConfirmation ?? existing?.requiresConfirmation;
  const bookingType = {
    ...command.bookingType,
    ...(strategy === undefined ? {} : { assignmentStrategy: strategy }),
    ...(requiresConfirmation === undefined ? {} : { requiresConfirmation }),
    ...(bookingLimits === undefined ? {} : { bookingLimits }),
  };
  // The resource-side check cannot see a type written after it, so this write checks too.
  if (bookingType.archivedAt === null && reliesOnMissingDefault(state, tenantId, bookingType)) {
    return { ok: false, reason: "conflict" };
  }
  for (const assignment of bookingType.assignments) {
    const resource = state.resources.get(key(tenantId, assignment.resourceId));
    if (resource?.archivedAt == null) continue;
    // An edit can retain a host. Only an archived type can drop its schedule during cleanup.
    const retained = existing?.assignments.some(
      (previous) =>
        previous.resourceId === assignment.resourceId &&
        (previous.scheduleId === assignment.scheduleId ||
          (bookingType.archivedAt !== null && assignment.scheduleId === null)),
    );
    if (!retained) return { ok: false, reason: "conflict" };
  }
  const result = upsert(state.bookingTypes, bookingType, command.expectedVersion);
  if (!result.ok) return result;
  if ((strategy ?? "collective") !== (existing?.assignmentStrategy ?? "collective")) {
    state.roundRobinCursors.delete(key(tenantId, bookingType.id));
  }
  for (const assignment of command.bookingType.assignments) {
    requireReference(state.resources, tenantId, assignment.resourceId);
    requireReference(state.schedules, tenantId, assignment.scheduleId);
  }
  return result;
}

function deleteSchedule(
  state: MemoryState,
  command: Extract<BookingCommand, { type: "schedule.delete" }>,
): CommandResult {
  const tenantId = command.tenantId;
  const identity = key(tenantId, command.scheduleId);
  const current = state.schedules.get(identity);
  if (current === undefined) return { ok: false, reason: "not_found" };
  const failure = versionFailure(current, command.expectedVersion);
  if (failure !== undefined) return failure;
  const defaultReference = [...state.resources.values()].some(
    (resource) =>
      resource.tenantId === tenantId && resource.defaultScheduleId === command.scheduleId,
  );
  const assignmentReference = [...state.bookingTypes.values()].some(
    (bookingType) =>
      bookingType.tenantId === tenantId &&
      bookingType.assignments.some((assignment) => assignment.scheduleId === command.scheduleId),
  );
  if (defaultReference || assignmentReference) return { ok: false, reason: "conflict" };
  state.schedules.delete(identity);
  return success();
}

function setOverrides(
  state: MemoryState,
  command: Extract<BookingCommand, { type: "schedule.setOverrides" }>,
): CommandResult {
  const tenantId = command.tenantId;
  const schedule = state.schedules.get(key(tenantId, command.scheduleId));
  if (schedule === undefined) return { ok: false, reason: "not_found" };
  const failure = versionFailure(schedule, command.expectedVersion);
  if (failure !== undefined) return failure;
  validateOverrides(command.overrides);
  integer(schedule.version + 1, 1);

  const overrides = new Map(schedule.overrides.map((override) => [override.date, override]));
  for (const override of command.overrides) overrides.set(override.date, cleanOverride(override));

  state.schedules.set(key(tenantId, command.scheduleId), {
    ...schedule,
    version: schedule.version + 1,
    updatedAt: nextWriteInstant(command.updatedAt, schedule.updatedAt),
    overrides: [...overrides.values()].sort((a, b) => compareText(a.date, b.date)),
  });
  return success();
}

/** Applies one detached command, checking guarded versions before SQL semantic checks. */
export function dispatch(state: MemoryState, command: BookingCommand, now: number): CommandResult {
  const tenantId = command.tenantId;

  switch (command.type) {
    case "booking.create":
    case "booking.createRoundRobin":
    case "booking.reschedule":
    case "booking.setStatus":
      return executeBooking(state, command, now);
    case "resource.upsert": {
      const failure = versionFailure(
        state.resources.get(key(tenantId, command.resource.id)),
        command.expectedVersion === 0 ? undefined : command.expectedVersion,
      );
      if (failure !== undefined) return failure;
      validateConfiguration(command);
      const old = state.resources.get(key(tenantId, command.resource.id));
      if (
        old !== undefined &&
        command.expectedVersion !== 0 &&
        command.resource.capacity !== undefined
      ) {
        requireCondition(command.resource.capacity === (old.capacity ?? 1));
      }
      if (
        old !== undefined &&
        command.expectedVersion !== 0 &&
        old.defaultScheduleId !== null &&
        command.resource.defaultScheduleId === null &&
        dependsOnDefaultSchedule(state, tenantId, old.id)
      ) {
        return { ok: false, reason: "conflict" };
      }
      const capacity = command.resource.capacity ?? old?.capacity ?? 1;
      const resource = { ...command.resource, capacity };
      const result = upsert(state.resources, resource, command.expectedVersion);
      if (!result.ok) return result;
      requireReference(state.schedules, tenantId, command.resource.defaultScheduleId);
      return result;
    }
    case "schedule.upsert":
      return upsertSchedule(state, command);
    case "bookingType.upsert":
      return upsertBookingType(state, command);
    case "schedule.delete":
      return deleteSchedule(state, command);
    case "schedule.setOverrides":
      return setOverrides(state, command);
    case "idempotency.purgeExpired": {
      const cutoff = fromEpochMs(Math.min(Date.parse(command.before), now));
      let affected = 0;
      for (const [identity, claim] of state.claims) {
        const [claimTenant] = JSON.parse(identity) as string[];
        if (claimTenant === tenantId && claim.expiresAt <= cutoff) {
          state.claims.delete(identity);
          affected++;
        }
      }
      return success(null, affected);
    }
    default:
      throw adapterError("command_invalid");
  }
}

function fields<T, K extends keyof T>(value: T, names: readonly K[]): Pick<T, K> {
  const result = {} as Pick<T, K>;
  for (const name of names) result[name] = value[name];
  return result;
}

function cleanOverride(value: DateOverride): DateOverride {
  return {
    date: value.date,
    intervals: value.intervals.map((interval) => fields(interval, ["start", "end"])),
  };
}

type Configuration =
  | Omit<Resource, "version">
  | Omit<Schedule, "version">
  | Omit<BookingType, "version">;

function cleanConfiguration(value: Configuration): Configuration {
  const common = fields(value, ["id", "tenantId", "name", "createdAt", "updatedAt"]);
  if ("kind" in value) {
    return {
      ...common,
      ...fields(value, ["kind", "defaultScheduleId", "metadata", "archivedAt"]),
      ...(value.capacity === undefined || value.capacity === 1 ? {} : { capacity: value.capacity }),
    };
  }
  if ("rules" in value) {
    const schedule = value;
    return {
      ...common,
      ...fields(schedule, ["resourceId", "timeZone"]),
      rules: schedule.rules.map((rule) => fields(rule, ["weekday", "start", "end"])),
      overrides: schedule.overrides.map(cleanOverride),
    };
  }
  const bookingType = value;
  return {
    ...common,
    ...fields(bookingType, [
      "slug",
      "durationMinutes",
      "slotIntervalMinutes",
      "bufferBeforeMinutes",
      "bufferAfterMinutes",
      "minNoticeMinutes",
      "metadata",
      "archivedAt",
    ]),
    ...(bookingType.assignmentStrategy === "round-robin"
      ? { assignmentStrategy: bookingType.assignmentStrategy }
      : {}),
    bookingWindow: fields(bookingType.bookingWindow, ["kind", "days"]),
    ...(bookingType.requiresConfirmation === true ? { requiresConfirmation: true } : {}),
    ...(bookingType.bookingLimits === undefined
      ? {}
      : { bookingLimits: { ...bookingType.bookingLimits } }),
    assignments: bookingType.assignments.map((assignment) =>
      fields(assignment, ["resourceId", "scheduleId"]),
    ),
  };
}

function cleanBooking(value: Booking): Booking {
  return {
    ...fields(value, [
      "id",
      "tenantId",
      "bookingTypeId",
      "status",
      "startsAt",
      "endsAt",
      "version",
      "metadata",
      "createdAt",
      "updatedAt",
    ]),
    ...(value.approvalRequired === true ? { approvalRequired: true } : {}),
    ...(value.holdExpiresAt === undefined ? {} : { holdExpiresAt: value.holdExpiresAt }),
    ...(value.seriesId === undefined ? {} : { seriesId: value.seriesId }),
    ...(value.seriesIndex === undefined ? {} : { seriesIndex: value.seriesIndex }),
    cancellation: value.cancellation === null ? null : fields(value.cancellation, ["at", "reason"]),
    allocations: value.allocations.map((allocation) => ({
      ...fields(allocation, [
        "resourceId",
        "startsAt",
        "endsAt",
        "blockedStartsAt",
        "blockedEndsAt",
      ]),
      ...(allocation.seats === undefined || allocation.seats === 1
        ? {}
        : { seats: allocation.seats }),
    })),
    attendees: value.attendees.map((attendee) =>
      fields(attendee, ["name", "email", "role", "timeZone", "externalId", "metadata"]),
    ),
  };
}
