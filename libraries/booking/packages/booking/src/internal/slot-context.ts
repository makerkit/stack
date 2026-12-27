import { assertBookingLimitsSupported } from "./booking-limits.ts";
import {
  BookingError,
  fromEpochMs,
  parseInterval,
  toEpochMs,
  validateBookingRequestForStaff,
} from "@makerkit/booking-core";
import type {
  Assignment,
  BookingType,
  InstantInput,
  IntervalMs,
  Resource,
  Schedule,
  Slot,
  ValidateBookingRequestResult,
} from "@makerkit/booking-core";
import { gapWindow } from "./gap-window.ts";
import { requireBlocks } from "../namespaces/blocks.ts";
import type { SeatRange } from "./capacity.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import { assertAssignmentCount } from "./assignment-count.ts";
import {
  assertCapacitySupported,
  capacityBlockedRanges,
  MAX_BUSY_RANGES_PER_RESOURCE,
  normalizeSeatCount,
} from "./capacity.ts";
import { compareText } from "./compare-text.ts";
import type { ServiceContext } from "./context.ts";
import { validateOperationOptions } from "./operation-options.ts";
import { readResource } from "./read-resource.ts";
import { assertIdentifier, parseField, validationError } from "./validation.ts";

interface OccupiedRange extends SeatRange {
  bookingId?: string;
}

interface ResourceSchedule {
  externalBusy?: IntervalMs[];
  resourceId: string;
  resourceVersion: number;
  schedule: Schedule;
  capacity?: number;
}

export interface SlotContext {
  gapMinutes?: number;
  manual?: { allowEnded: boolean };
  bookingType: BookingType;
  resources: ResourceSchedule[];
  selectOne: boolean;
  seats: number;
}

export function assertRoundRobinSupported<Tx>(context: ServiceContext<Tx, MetadataSchemas>): void {
  if (context.adapter.capabilities.roundRobin !== true) {
    throw validationError("unsupported_assignment_strategy", "round-robin", ["assignmentStrategy"]);
  }
}

/** Classify once at the request clock using the effective duration, even across lock waits. */
export function isHistoricalRoundRobin<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  slot: SlotContext,
  resourceId: string | undefined,
  startsAt: string,
  nowMs: number,
): boolean {
  if (!slot.selectOne || !slot.manual?.allowEnded) return false;
  const endMs = toEpochMs(startsAt) + slot.bookingType.durationMinutes * 60_000;
  if (nowMs < endMs) return false;

  // A live roster cannot tell us who actually performed a past service.
  if (resourceId === undefined) {
    throw validationError("resource_mismatch", resourceId, ["resourceId"]);
  }
  if (!context.adapter.capabilities.historicalRoundRobin) {
    throw validationError("unsupported_assignment_strategy", "round-robin", ["bookingTypeId"]);
  }
  return true;
}

/** Loads active tenant-local configuration without reading the operation clock. */
export async function resolveSlotContext<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: { bookingTypeId: string; resourceId?: string; seats?: number },
  options?: OperationOptions<Tx>,
  bookedResourceIds?: string[],
): Promise<SlotContext> {
  assertIdentifier(input.bookingTypeId, ["bookingTypeId"]);
  if (input.resourceId !== undefined) {
    assertIdentifier(input.resourceId, ["resourceId"]);
  }

  const seats = normalizeSeatCount(input.seats, "seats");
  assertCapacitySupported(context, "seats", seats);
  options = validateOperationOptions(context, options);
  const bookingType = await context.adapter.read.bookingTypes.get(
    { tenantId, id: input.bookingTypeId },
    options,
  );
  if (bookingType === null) {
    throw new BookingError("NOT_FOUND", "Booking type not found");
  }

  if (bookingType.archivedAt !== null) {
    throw validationError("entity_archived", bookingType.id, ["bookingTypeId"]);
  }

  if (bookingType.bookingLimits !== undefined) {
    assertBookingLimitsSupported(context, bookingType.bookingLimits);
  }
  assertAssignmentCount(bookingType.assignments.length);
  const assignments = new Map(
    bookingType.assignments.map((assignment, index) => [
      assignment.resourceId,
      { assignment, index },
    ]),
  );
  if (assignments.size !== bookingType.assignments.length) {
    throw validationError("invalid_assignment_count", bookingType.assignments.length, [
      "assignments",
    ]);
  }

  if (input.resourceId !== undefined && !assignments.has(input.resourceId)) {
    throw validationError("resource_mismatch", input.resourceId, ["resourceId"]);
  }

  if (bookingType.assignmentStrategy === "round-robin") assertRoundRobinSupported(context);

  const selectOne =
    bookedResourceIds === undefined && bookingType.assignmentStrategy === "round-robin";
  const pinned = selectOne ? input.resourceId : undefined;
  const resourceIds = (
    bookedResourceIds ?? (pinned === undefined ? [...assignments.keys()] : [pinned])
  ).toSorted(compareText);
  const resources: ResourceSchedule[] = [];
  const schedules = new Map<string, Schedule>();
  for (const resourceId of resourceIds) {
    const entry = assignments.get(resourceId);
    if (entry === undefined) {
      throw validationError("resource_mismatch", resourceId, ["resourceId"]);
    }

    const resource = await readResource(context, tenantId, resourceId, options);
    if (resource.archivedAt !== null) {
      // Only an unpinned pool can substitute a different host, never a reschedule.
      if (selectOne && pinned === undefined) continue;
      throw validationError("entity_archived", resource.id, ["resourceId"]);
    }

    const resourceSchedule = await resolveResourceSchedule(
      context,
      tenantId,
      resource,
      entry.assignment,
      entry.index,
      schedules,
      options,
    );
    resources.push(resourceSchedule);
  }

  if (resources.length === 0 && resourceIds.length > 0) {
    throw validationError("entity_archived", resourceIds[0], ["resourceId"]);
  }

  return { bookingType, resources, selectOne, seats };
}

async function resolveResourceSchedule<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  resource: Resource,
  assignment: Assignment,
  index: number,
  schedules: Map<string, Schedule>,
  options?: OperationOptions<Tx>,
): Promise<ResourceSchedule> {
  const capacity = normalizeSeatCount(resource.capacity, "capacity");
  assertCapacitySupported(context, "capacity", capacity);
  const scheduleId = assignment.scheduleId ?? resource.defaultScheduleId;
  const path = ["assignments", index, "scheduleId"];
  if (scheduleId === null) {
    throw validationError("schedule_required", scheduleId, path);
  }

  let schedule = schedules.get(scheduleId);
  if (schedule === undefined) {
    const stored = await context.adapter.read.schedules.get({ tenantId, id: scheduleId }, options);
    if (stored === null) throw new BookingError("NOT_FOUND", "Schedule not found");
    schedules.set(scheduleId, stored);
    schedule = stored;
  }

  if (schedule.resourceId !== null && schedule.resourceId !== resource.id) {
    throw validationError("schedule_resource_mismatch", scheduleId, path);
  }

  return {
    resourceId: resource.id,
    resourceVersion: resource.version,
    schedule,
    ...(capacity === 1 ? {} : { capacity }),
  };
}

function placementDeadline(context: SlotContext, startsAt: string): { noticeThrough?: string } {
  // Retain the version checks even when there is no destination deadline.
  if (context.manual?.allowEnded) return {};

  // Storage checks an inclusive cutoff under lock. The end of a visit is exclusive.
  const start = toEpochMs(startsAt);
  const cutoff = context.manual
    ? start + context.bookingType.durationMinutes * 60_000 - 1
    : start - context.bookingType.minNoticeMinutes * 60_000;
  return { noticeThrough: fromEpochMs(cutoff) };
}

/** Record only resources admitted by the availability check; storage verifies them before writing. */
export function bookingAdmission(
  context: SlotContext,
  resourceIds: readonly string[],
  startsAt: string,
) {
  const admitted = new Set(resourceIds);
  return {
    ...placementDeadline(context, startsAt),
    ...(context.gapMinutes === undefined ? {} : { gapMinutes: context.gapMinutes }),
    bookingTypeVersion: context.bookingType.version,
    resources: context.resources
      .filter(({ resourceId }) => admitted.has(resourceId))
      .map(({ resourceId, resourceVersion, schedule }) => ({
        resourceId,
        resourceVersion,
        scheduleId: schedule.id,
        scheduleVersion: schedule.version,
      })),
  };
}

/** Whether storage would verify the same versions for both reads; see {@link bookingAdmission}. */
export function sameAdmissionVersions(previous: SlotContext, current: SlotContext): boolean {
  if (previous.bookingType.version !== current.bookingType.version) return false;
  if (previous.resources.length !== current.resources.length) return false;

  // Both lists are sorted by resource ID, so matching positions name the same resource.
  return previous.resources.every((resource, index) => {
    const other = current.resources[index]!;
    return (
      resource.resourceId === other.resourceId &&
      resource.resourceVersion === other.resourceVersion &&
      resource.schedule.id === other.schedule.id &&
      resource.schedule.version === other.schedule.version
    );
  });
}

export function validateSlotRequest(
  { bookingType, resources, selectOne, seats, manual }: SlotContext,
  blocked: Map<string, OccupiedRange[]>,
  startsAt: InstantInput,
  now: string,
  maxRangeDays: number,
) {
  let slot: Slot | undefined;
  let rejection: Extract<ValidateBookingRequestResult, { valid: false }> | undefined;
  const eligibleResourceIds: string[] = [];

  // Every resource uses the same booking rules and start, but its own grid and conflicts.
  for (const { resourceId, schedule, capacity = 1, externalBusy = [] } of resources) {
    const result: ValidateBookingRequestResult =
      seats > capacity
        ? {
            valid: false,
            code: "SLOT_UNAVAILABLE",
            details: { reason: "blocked_range_overlap", value: String(startsAt) },
          }
        : validateBookingRequestForStaff(
            {
              schedule,
              bookingType,
              resourceIds: [resourceId],
              startsAt,
              blocked: capacityBlockedRanges(blocked.get(resourceId) ?? [], capacity, seats),
              externalBusy,
              now,
            },
            manual
              ? { maxRangeDays, placement: "manual", allowEnded: manual.allowEnded }
              : { maxRangeDays },
          );
    if (!result.valid) {
      if (!selectOne) return result;
      if (rejection === undefined || result.code === "SLOT_UNAVAILABLE") rejection = result;
      continue;
    }
    slot ??= result.slot;
    eligibleResourceIds.push(resourceId);
  }

  if (slot !== undefined) {
    return { valid: true as const, slot: { ...slot, resourceIds: eligibleResourceIds } };
  }
  if (rejection !== undefined) return rejection;
  throw validationError("invalid_assignment_count", 0, ["assignments"]);
}

/** A list's candidate-start window or a single candidate, with optional self-exclusion. */
export type SlotBlockingInput = (
  | { range: { from: InstantInput; to: InstantInput }; startsAt?: never; maxPerResource?: number }
  | { startsAt: InstantInput; range?: never; maxPerResource?: never }
) & { excludeBookingId?: string };

/** Reads authoritative stored bounds over the complete buffered window (ADR-0006). */
export async function readSlotBlockedRanges<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  slotContext: SlotContext,
  input: SlotBlockingInput,
  options?: OperationOptions<Tx>,
): Promise<Map<string, OccupiedRange[]>> {
  options = validateOperationOptions(context, options);
  if (input.excludeBookingId !== undefined) {
    assertIdentifier(input.excludeBookingId, ["excludeBookingId"]);
  }

  const gapMs = (slotContext.gapMinutes ?? 0) * 60_000;
  if (slotContext.gapMinutes !== undefined) requireBlocks(context);
  const window = getBufferedWindow(slotContext.bookingType, input);
  const range = gapWindow(window, gapMs);
  const resourceIds = slotContext.resources
    .filter(({ capacity = 1 }) => capacity >= slotContext.seats)
    .map(({ resourceId }) => resourceId);
  if (resourceIds.length === 0) return new Map();

  // Only one allocation per resource can belong to the booking excluded after the read.
  const budget = input.maxPerResource ?? MAX_BUSY_RANGES_PER_RESOURCE;
  const maxPerResource = input.excludeBookingId === undefined ? budget : budget + 1;
  const { blocked } = await context.adapter.read.bookings.findBlocking(
    { tenantId, resourceIds, range, maxPerResource },
    options,
  );

  // Only booking neighbours need a gap. Clip the expanded intervals to the query
  // window so an allocation far outside the calendar cannot overflow a time bound.
  const byResource = new Map<string, OccupiedRange[]>();
  function append(resourceId: string, interval: OccupiedRange) {
    const ranges = byResource.get(resourceId) ?? [];
    if (ranges.length >= budget) throw validationError("busy_ranges_too_large", ranges.length + 1);
    ranges.push(interval);
    byResource.set(resourceId, ranges);
  }

  for (const allocation of blocked) {
    if (allocation.bookingId === input.excludeBookingId) continue;
    append(
      allocation.resourceId,
      gapMs === 0
        ? allocation
        : {
            bookingId: allocation.bookingId,
            startMs: Math.max(window.startMs, allocation.startMs - gapMs),
            endMs: Math.min(window.endMs, allocation.endMs + gapMs),
          },
    );
  }

  if (context.adapter.blocks) {
    const capacities = new Map(
      slotContext.resources.map(({ resourceId, capacity = 1 }) => [resourceId, capacity]),
    );
    const { blocks } = await context.adapter.blocks.read(
      {
        tenantId,
        resourceIds,
        range: { startsAt: fromEpochMs(window.startMs), endsAt: fromEpochMs(window.endMs) },
        limit: budget * resourceIds.length + 1,
        includeReason: false,
      },
      options,
    );
    for (const block of blocks) {
      append(block.resourceId, {
        startMs: toEpochMs(block.startsAt),
        endMs: block.endsAt === null ? window.endMs : toEpochMs(block.endsAt),
        seats: capacities.get(block.resourceId)!,
      });
    }
  }

  return byResource;
}

function getBufferedWindow(bookingType: BookingType, input: SlotBlockingInput): IntervalMs {
  let firstStartMs: number;
  let lastStartMs: number;
  if (input.range !== undefined) {
    const range = parseField(input.range, ["range"], (value) =>
      parseInterval({ startsAt: value.from, endsAt: value.to }),
    );
    firstStartMs = toEpochMs(range.startsAt);
    lastStartMs = toEpochMs(range.endsAt);
  } else {
    firstStartMs = parseField(input.startsAt, ["startsAt"], toEpochMs);
    lastStartMs = firstStartMs;
  }

  const startMs = firstStartMs - bookingType.bufferBeforeMinutes * 60_000;
  const endMs =
    lastStartMs + (bookingType.durationMinutes + bookingType.bufferAfterMinutes) * 60_000;

  // Validate expanded bounds before adapter I/O, including UTC year overflow.
  const startPath = input.range === undefined ? ["startsAt"] : ["range", "from"];
  const endPath = input.range === undefined ? ["startsAt"] : ["range", "to"];
  parseField(startMs, startPath, fromEpochMs);
  parseField(endMs, endPath, fromEpochMs);

  return { startMs, endMs };
}
