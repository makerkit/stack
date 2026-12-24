import { configurationResult, bookingTypeSnapshot } from "../../internal/configuration-result.ts";
import {
  assertBookingLimitsSupported,
  normalizeBookingLimits,
} from "../../internal/booking-limits.ts";
import { assertRoundRobinSupported } from "../../internal/slot-context.ts";
import { assertAssignmentCount } from "../../internal/assignment-count.ts";
import {
  assertIdentifier,
  assertInput,
  assertString,
  snapshotArray,
  snapshotInput,
  type ValidationPath,
  validateMinutes,
  validationError,
} from "../../internal/validation.ts";
import {
  assertCommandSucceeded,
  invalidCommandResult,
  isConfigurationConflict,
} from "../../internal/command-result.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { BookingError, MAX_BOOKING_DURATION_MINUTES } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import { validateMetadata } from "../../internal/metadata.ts";
import { validatePagination } from "../../internal/pagination.ts";
import { assertApprovalsSupported, normalizeApprovalPolicy } from "../../internal/approvals.ts";
import type { Assignment, BookingType, BookingWindow } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type {
  BookingTypesNamespace,
  CreateBookingTypeInput,
} from "../../namespaces/booking-types.ts";
import type { OperationOptions } from "../../options.ts";
import { MAX_BOOKING_WINDOW_DAYS } from "@makerkit/booking-core";

// DEC013 cap; core defines the same constant but has not exported it publicly.

/** Validates the inclusive 366-day booking duration cap (PRD 09 DEC012). */
export function validateBookingDuration(
  value: unknown,
  path: ValidationPath = ["durationMinutes"],
): number {
  const durationMinutes = validateMinutes(value, path);
  if (durationMinutes > MAX_BOOKING_DURATION_MINUTES) {
    throw validationError("out_of_range", durationMinutes, path);
  }

  return durationMinutes;
}

/**
 * Validates a buffer and caps it at the booking duration limit. A larger buffer
 * pushes the blocked window outside the supported years, which would make every
 * availability and booking call for the type fail.
 */
export function validateBufferMinutes(
  value: unknown,
  field: "bufferBeforeMinutes" | "bufferAfterMinutes",
): number {
  const bufferMinutes = validateMinutes(value, [field], { allowZero: true });
  if (bufferMinutes > MAX_BOOKING_DURATION_MINUTES) {
    throw validationError("out_of_range", bufferMinutes, [field]);
  }

  return bufferMinutes;
}

/** Validates a rolling booking window and applies the creation default. */
export function normalizeWindow(value: unknown): BookingWindow {
  if (value === undefined) {
    return { kind: "rolling", days: 365 };
  }

  value = snapshotInput(value, ["bookingWindow"]);
  assertInput(value, ["bookingWindow"]);
  if (value.kind !== "rolling") {
    throw validationError("invalid_field", value.kind, ["bookingWindow", "kind"]);
  }

  const days = validateMinutes(value.days, ["bookingWindow", "days"], { allowZero: true });
  if (days > MAX_BOOKING_WINDOW_DAYS) {
    throw validationError("out_of_range", days, ["bookingWindow", "days"]);
  }

  return { kind: "rolling", days };
}

/** Validates the required resource set and normalizes optional schedule overrides. */
export function normalizeAssignments(value: unknown): Assignment[] {
  const assignments = snapshotArray(value, ["assignments"], assertAssignmentCount);

  const resourceIds = new Set<string>();
  return assignments.map((entry, index) => {
    const path = ["assignments", index];
    const assignment = snapshotInput(entry, path) as Record<string, unknown>;
    assertIdentifier(assignment.resourceId, [...path, "resourceId"]);
    if (resourceIds.has(assignment.resourceId)) {
      throw validationError("invalid_field", assignment.resourceId, [...path, "resourceId"]);
    }
    resourceIds.add(assignment.resourceId);
    if (assignment.scheduleId !== undefined) {
      assertIdentifier(assignment.scheduleId, [...path, "scheduleId"]);
    }

    return {
      resourceId: assignment.resourceId,
      scheduleId: assignment.scheduleId ?? null,
    };
  });
}

export async function validateAssignments<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  assignments: Assignment[],
  options?: OperationOptions<Tx>,
  archivedAssignments?: readonly Assignment[],
): Promise<void> {
  for (const [index, assignment] of assignments.entries()) {
    await validateAssignmentReferences(
      context,
      tenantId,
      assignment,
      index,
      options,
      archivedAssignments,
    );
  }
}

/** Requires tenant-local active resources and compatible effective schedules. */
async function validateAssignmentReferences<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  assignment: Assignment,
  index: number,
  options?: OperationOptions<Tx>,
  archivedAssignments?: readonly Assignment[],
): Promise<void> {
  const resource = await context.adapter.read.resources.get(
    { tenantId, id: assignment.resourceId },
    options,
  );
  if (resource === null) {
    throw new BookingError("NOT_FOUND", "Assignment resource not found");
  }

  // An archived type may keep or drop existing references during cleanup.
  // Adding a resource or changing its schedule still requires an active resource.
  const previous = archivedAssignments?.find((item) => item.resourceId === resource.id);
  if (previous && assignment.scheduleId === null) return;

  if (resource.archivedAt !== null && previous?.scheduleId !== assignment.scheduleId) {
    throw validationError("entity_archived", assignment.resourceId, [
      "assignments",
      index,
      "resourceId",
    ]);
  }

  const scheduleId = assignment.scheduleId ?? resource.defaultScheduleId;
  // Refuse here rather than at the first availability query, where the cause is far away.
  if (scheduleId === null) {
    if (!archivedAssignments) throw scheduleRequired(assignment, index);
    return;
  }

  const schedule = await context.adapter.read.schedules.get({ tenantId, id: scheduleId }, options);
  if (schedule === null) {
    throw new BookingError("NOT_FOUND", "Assignment schedule not found");
  }

  if (schedule.resourceId !== null && schedule.resourceId !== resource.id) {
    throw validationError("schedule_resource_mismatch", scheduleId, [
      "assignments",
      index,
      "scheduleId",
    ]);
  }
}

/** Identify a resource archived or stripped of its default after assignment validation. */
export async function assertAssignmentsKept<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  result: unknown,
  assignments: readonly Assignment[],
  options?: OperationOptions<Tx>,
  previousType?: BookingType,
): Promise<void> {
  if (!isConfigurationConflict(result)) return;
  const archived = previousType?.archivedAt != null;

  for (const [index, assignment] of assignments.entries()) {
    const resource = await context.adapter.read.resources.get(
      { tenantId, id: assignment.resourceId },
      options,
    );
    const previous = previousType?.assignments.find(
      (item) => item.resourceId === assignment.resourceId,
    );
    const retained =
      previous !== undefined &&
      (assignment.scheduleId === previous.scheduleId ||
        (archived && assignment.scheduleId === null));
    if (!retained && resource?.archivedAt != null) {
      throw validationError("entity_archived", assignment.resourceId, [
        "assignments",
        index,
        "resourceId",
      ]);
    }
    if (!archived && assignment.scheduleId === null && resource?.defaultScheduleId === null) {
      throw scheduleRequired(assignment, index);
    }
  }
  if (archived) throw invalidCommandResult();
  const scheduleless = [...assignments.entries()].filter(
    ([, assignment]) => assignment.scheduleId === null,
  );
  const [first] = scheduleless;
  if (first === undefined) throw invalidCommandResult();
  throw scheduleRequired(first[1], first[0]);
}

function scheduleRequired(assignment: Assignment, index: number): BookingError {
  return validationError("schedule_required", assignment.resourceId, [
    "assignments",
    index,
    "scheduleId",
  ]);
}

export function normalizeAssignmentStrategy(
  value: unknown,
): Pick<BookingType, "assignmentStrategy"> {
  if (value === undefined) return {};
  if (value !== "collective" && value !== "round-robin") {
    throw validationError("invalid_field", value, ["assignmentStrategy"]);
  }
  return { assignmentStrategy: value };
}

function normalizeFields(
  input: CreateBookingTypeInput,
): Omit<BookingType, "id" | "tenantId" | "version" | "createdAt" | "updatedAt"> {
  assertString(input.name, ["name"]);
  if (input.id !== undefined) {
    assertIdentifier(input.id, ["id"]);
  }

  if (input.slug !== undefined) {
    assertIdentifier(input.slug, ["slug"]);
  }

  const bookingLimits = normalizeBookingLimits(input.bookingLimits);
  const durationMinutes = validateBookingDuration(input.durationMinutes);
  const slotIntervalMinutes = validateMinutes(
    input.slotIntervalMinutes === undefined ? durationMinutes : input.slotIntervalMinutes,
    ["slotIntervalMinutes"],
  );

  return {
    name: input.name,
    slug: input.slug ?? null,
    durationMinutes,
    slotIntervalMinutes,
    bufferBeforeMinutes: validateBufferMinutes(
      input.bufferBeforeMinutes === undefined ? 0 : input.bufferBeforeMinutes,
      "bufferBeforeMinutes",
    ),
    bufferAfterMinutes: validateBufferMinutes(
      input.bufferAfterMinutes === undefined ? 0 : input.bufferAfterMinutes,
      "bufferAfterMinutes",
    ),
    minNoticeMinutes: validateMinutes(
      input.minNoticeMinutes === undefined ? 0 : input.minNoticeMinutes,
      ["minNoticeMinutes"],
      { allowZero: true },
    ),
    bookingWindow: normalizeWindow(input.bookingWindow),
    ...(bookingLimits === undefined ? {} : { bookingLimits }),
    assignments: normalizeAssignments(input.assignments),
    ...normalizeAssignmentStrategy(input.assignmentStrategy),
    ...normalizeApprovalPolicy(input.requiresConfirmation),
    metadata: validateMetadata(input.metadata),
    archivedAt: null,
  };
}

/** Creates the tenant-scoped booking-type create/get/list services (ADR-0013/0017). */
export function createBookingTypeCreateRead<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): Pick<BookingTypesNamespace<Tx>, "create" | "get" | "list"> {
  const get: BookingTypesNamespace<Tx>["get"] = async (input, options) => {
    input = snapshotInput(input);
    assertIdentifier(input.id, ["id"]);
    options = validateOperationOptions(context, options);
    createOperationContext(context, tenantId);

    const bookingType = await context.adapter.read.bookingTypes.get(
      { tenantId, id: input.id },
      options,
    );
    if (bookingType === null) {
      throw new BookingError("NOT_FOUND", "Booking type not found");
    }

    return bookingType;
  };

  return {
    create: async (input, options) => {
      input = snapshotInput(input);
      const fields = normalizeFields(input);
      if (fields.requiresConfirmation !== undefined) assertApprovalsSupported(context);
      if (fields.bookingLimits !== undefined) {
        assertBookingLimitsSupported(context, fields.bookingLimits);
      }
      if (fields.assignmentStrategy === "round-robin") assertRoundRobinSupported(context);
      options = validateOperationOptions(context, options);

      const operation = createOperationContext(context, tenantId);
      await validateAssignments(context, tenantId, fields.assignments, options);

      const id = input.id === undefined ? operation.generateId("btyp") : input.id;
      const result = await context.adapter.execute(
        {
          type: "bookingType.upsert",
          tenantId,
          expectedVersion: 0,
          bookingType: {
            ...fields,
            id,
            tenantId,
            createdAt: operation.now,
            updatedAt: operation.now,
          },
        },
        options,
      );
      await assertAssignmentsKept(context, tenantId, result, fields.assignments, options);
      assertCommandSucceeded(result, id);

      const persisted = await context.adapter.read.bookingTypes.get({ tenantId, id }, options);
      return configurationResult(persisted, 1, () =>
        bookingTypeSnapshot({
          ...fields,
          id,
          tenantId,
          createdAt: operation.now,
          updatedAt: operation.now,
          version: 1,
        }),
      );
    },
    get,
    list: async (input = {}, options) => {
      input = snapshotInput(input);
      const pagination = validatePagination(input);
      options = validateOperationOptions(context, options);
      createOperationContext(context, tenantId);

      return context.adapter.read.bookingTypes.list({ tenantId, ...pagination }, options);
    },
  };
}
