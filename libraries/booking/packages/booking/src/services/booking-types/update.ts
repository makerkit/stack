import { configurationResult, bookingTypeSnapshot } from "../../internal/configuration-result.ts";
import {
  assertBookingLimitsSupported,
  normalizeBookingLimits,
} from "../../internal/booking-limits.ts";
import { assertRoundRobinSupported } from "../../internal/slot-context.ts";
import {
  assertIdentifier,
  assertString,
  snapshotInput,
  validateMinutes,
} from "../../internal/validation.ts";
import { assertCommandSucceeded } from "../../internal/command-result.ts";
import { configurationGuard, validateOperationOptions } from "../../internal/operation-options.ts";
import { BookingError } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import { validateMetadata } from "../../internal/metadata.ts";
import {
  assertAssignmentsKept,
  normalizeAssignments,
  normalizeAssignmentStrategy,
  normalizeWindow,
  validateAssignments,
  validateBookingDuration,
  validateBufferMinutes,
} from "./create-read.ts";
import { assertApprovalsSupported, normalizeApprovalPolicy } from "../../internal/approvals.ts";
import type { BookingType } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type {
  BookingTypesNamespace,
  UpdateBookingTypeInput,
} from "../../namespaces/booking-types.ts";
import type { OperationOptions } from "../../options.ts";

export function normalizePatch(input: Omit<UpdateBookingTypeInput, "id">): Partial<BookingType> {
  const patch: Partial<BookingType> = {
    ...normalizeAssignmentStrategy(input.assignmentStrategy),
    ...normalizeApprovalPolicy(input.requiresConfirmation),
  };

  if (input.name !== undefined) {
    assertString(input.name, ["name"]);
    patch.name = input.name;
  }

  if (input.slug !== undefined) {
    if (input.slug !== null) {
      assertIdentifier(input.slug, ["slug"]);
    }

    patch.slug = input.slug;
  }

  if (input.durationMinutes !== undefined) {
    patch.durationMinutes = validateBookingDuration(input.durationMinutes);
  }

  if (input.slotIntervalMinutes !== undefined) {
    patch.slotIntervalMinutes = validateMinutes(input.slotIntervalMinutes, ["slotIntervalMinutes"]);
  }

  for (const field of ["bufferBeforeMinutes", "bufferAfterMinutes"] as const) {
    if (input[field] !== undefined) {
      patch[field] = validateBufferMinutes(input[field], field);
    }
  }

  if (input.minNoticeMinutes !== undefined) {
    patch.minNoticeMinutes = validateMinutes(input.minNoticeMinutes, ["minNoticeMinutes"], {
      allowZero: true,
    });
  }

  if (input.bookingWindow !== undefined) {
    patch.bookingWindow = normalizeWindow(input.bookingWindow);
  }

  if (input.bookingLimits !== null) {
    const bookingLimits = normalizeBookingLimits(input.bookingLimits);
    if (bookingLimits !== undefined) patch.bookingLimits = bookingLimits;
  }

  if (input.assignments !== undefined) {
    patch.assignments = normalizeAssignments(input.assignments);
  }

  if (input.metadata !== undefined) {
    patch.metadata = validateMetadata(input.metadata);
  }

  return patch;
}

/** Creates guarded booking-type update/archive services (ADR-0006/0020). */
export function createBookingTypeUpdate<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): Pick<BookingTypesNamespace<Tx>, "update" | "archive"> {
  async function load(id: string, options?: OperationOptions<Tx>): Promise<BookingType> {
    const current = await context.adapter.read.bookingTypes.get({ tenantId, id }, options);
    if (current === null) {
      throw new BookingError("NOT_FOUND", "Booking type not found");
    }

    return current;
  }

  async function persist(
    current: BookingType,
    patch: Partial<BookingType>,
    now: string,
    options?: OperationOptions<Tx>,
    clearBookingLimits = false,
  ): Promise<BookingType> {
    if ((patch.assignmentStrategy ?? current.assignmentStrategy) === "round-robin") {
      assertRoundRobinSupported(context);
    }
    const { version, bookingLimits, ...fields } = current;
    // Clearing limits is itself a limits command, so it needs an adapter that stores them.
    const standingLimits = clearBookingLimits ? {} : (patch.bookingLimits ?? bookingLimits);
    if (standingLimits !== undefined) assertBookingLimitsSupported(context, standingLimits);
    const result = await context.adapter.execute(
      {
        type: "bookingType.upsert",
        tenantId,
        expectedVersion: version,
        ...(clearBookingLimits ? { clearBookingLimits: true } : {}),
        bookingType: { ...fields, ...patch, updatedAt: now },
      },
      options,
    );
    const written = { ...fields, ...patch };
    if (written.archivedAt === null || patch.assignments !== undefined) {
      await assertAssignmentsKept(context, tenantId, result, written.assignments, options, current);
    }
    assertCommandSucceeded(result);

    const persisted = await context.adapter.read.bookingTypes.get(
      { tenantId, id: current.id },
      options,
    );
    return configurationResult(persisted, version + 1, () =>
      bookingTypeSnapshot({
        ...fields,
        ...(!clearBookingLimits && bookingLimits !== undefined ? { bookingLimits } : {}),
        ...patch,
        updatedAt: now,
        version: version + 1,
      }),
    );
  }

  return {
    update: async (input, options) => {
      input = snapshotInput(input);
      assertIdentifier(input.id, ["id"]);
      const patch = normalizePatch(input);
      if (patch.requiresConfirmation !== undefined) assertApprovalsSupported(context);
      const checkVersion = configurationGuard(options);
      options = validateOperationOptions(context, options);

      const operation = createOperationContext(context, tenantId);
      const current = await load(input.id, options);
      checkVersion(current);
      if (patch.assignments !== undefined) {
        await validateAssignments(
          context,
          tenantId,
          patch.assignments,
          options,
          current.archivedAt === null ? undefined : current.assignments,
        );
      }

      return persist(current, patch, operation.now, options, input.bookingLimits === null);
    },
    archive: async (input, options) => {
      input = snapshotInput(input);
      assertIdentifier(input.id, ["id"]);
      const checkVersion = configurationGuard(options);
      options = validateOperationOptions(context, options);

      const operation = createOperationContext(context, tenantId);
      const current = await load(input.id, options);
      checkVersion(current);
      if (current.archivedAt !== null) {
        return current;
      }

      return persist(current, { archivedAt: operation.now }, operation.now, options);
    },
  };
}
