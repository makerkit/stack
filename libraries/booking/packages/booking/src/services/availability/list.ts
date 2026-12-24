import { applySchedulingPolicy, readSchedulingOptions } from "../../internal/scheduling-policy.ts";
import { filterSlotsByBookingLimits } from "../../internal/booking-limits.ts";
import { approvalWindowClosed, assertApprovalsSupported } from "../../internal/approvals.ts";
import { capacityBlockedRanges, MAX_BUSY_RANGES_PER_RESOURCE } from "../../internal/capacity.ts";
import { generateSlots, parseInstant, parseInterval, toEpochMs } from "@makerkit/booking-core";
import type { Slot } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import type { OperationContext, ServiceContext } from "../../internal/context.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { readMovableBooking, resolveRescheduleContext } from "../../internal/reschedule-context.ts";
import type { OperationOptions } from "../../options.ts";
import type { SlotContext } from "../../internal/slot-context.ts";
import { readSlotBlockedRanges, resolveSlotContext } from "../../internal/slot-context.ts";
import {
  assertIdentifier,
  parseField,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type {
  AvailabilityNamespace,
  InstantRangeInput,
  LocalDateRangeInput,
} from "../../namespaces/availability.ts";
import { validateBookingDuration } from "../booking-types/create-read.ts";
import { normalizeDateRange } from "./date-range.ts";

function normalizeRange(input: InstantRangeInput, maxRangeDays: number) {
  input = snapshotInput(input, ["range"]);
  const from = parseField(input.from, ["range", "from"], parseInstant);
  const to = parseField(input.to, ["range", "to"], parseInstant);
  parseField({ startsAt: from, endsAt: to }, ["range"], parseInterval);

  const elapsedDays = (toEpochMs(to) - toEpochMs(from)) / 86_400_000;
  if (elapsedDays > maxRangeDays) {
    throw validationError("range_too_large", elapsedDays, ["range"]);
  }

  return { from, to };
}

function normalizeSearchRange(
  input: { range?: InstantRangeInput; dates?: LocalDateRangeInput },
  maxRangeDays: number,
) {
  if ((input.range === undefined) === (input.dates === undefined)) {
    throw validationError("invalid_input", input, ["range"]);
  }

  if (input.dates !== undefined) return normalizeDateRange(input.dates, maxRangeDays);
  return {
    range: normalizeRange(input.range!, maxRangeDays),
    engineMaxRangeDays: maxRangeDays,
    includeSlot: undefined,
  };
}

/** Lists instant or inclusive viewer-date slots with one clock snapshot and complete conflict bounds. */
export function createAvailabilityList<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): AvailabilityNamespace<Tx, true>["list"] {
  return async (input, options) => {
    input = snapshotInput(input);
    const scheduling = readSchedulingOptions(context, options, "list");
    options = validateOperationOptions(context, options);
    const search = normalizeSearchRange(input, context.maxRangeDays);
    if (input.durationMinutes !== undefined) {
      validateBookingDuration(input.durationMinutes);
    }

    const operation = createOperationContext(context, tenantId);
    const slotContext = applySchedulingPolicy(
      await resolveSlotContext(context, tenantId, input, options),
      scheduling,
    );
    if (slotContext.bookingType.requiresConfirmation) assertApprovalsSupported(context);
    validateBookingDuration(slotContext.bookingType.durationMinutes);
    if (
      input.durationMinutes !== undefined &&
      input.durationMinutes !== slotContext.bookingType.durationMinutes
    ) {
      throw validationError("duration_mismatch", input.durationMinutes, ["durationMinutes"]);
    }

    return listSlots(context, operation, slotContext, search, options);
  };
}

export function createRescheduleAvailabilityList<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): AvailabilityNamespace<Tx, true>["listForReschedule"] {
  return async (input, options) => {
    input = snapshotInput(input);
    const scheduling = readSchedulingOptions(context, options, "listForReschedule");
    options = validateOperationOptions(context, options);
    assertIdentifier(input.bookingId, ["bookingId"]);
    if (input.destinationBookingTypeId !== undefined) {
      assertIdentifier(input.destinationBookingTypeId, ["destinationBookingTypeId"]);
    }
    const search = normalizeSearchRange(input, context.maxRangeDays);
    const operation = createOperationContext(context, tenantId);
    const booking = await readMovableBooking(
      context,
      operation,
      input.bookingId,
      options,
      scheduling,
    );
    const slotContext = await resolveRescheduleContext(
      context,
      tenantId,
      booking,
      options,
      scheduling,
      input.destinationBookingTypeId,
    );

    const { slots } = await listSlots(context, operation, slotContext, search, options, booking.id);
    return { bookingVersion: booking.version, slots };
  };
}

async function listSlots<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  operation: OperationContext,
  slotContext: SlotContext,
  { range, engineMaxRangeDays, includeSlot }: ReturnType<typeof normalizeSearchRange>,
  options: OperationOptions<Tx> | undefined,
  excludeBookingId?: string,
): Promise<{ slots: Slot[] }> {
  const { tenantId } = operation;
  // Entirely skipped viewer dates resolve to an empty interval, which core cannot generate.
  if (range.from === range.to) {
    return { slots: [] };
  }

  // Bound total work and output across resources while retaining the single-resource defaults.
  const perResourceBudget = Math.min(
    MAX_BUSY_RANGES_PER_RESOURCE,
    Math.floor(200_000 / slotContext.resources.length),
  );
  const blocked = await readSlotBlockedRanges(
    context,
    tenantId,
    slotContext,
    {
      range,
      maxPerResource: perResourceBudget,
      ...(excludeBookingId === undefined ? {} : { excludeBookingId }),
    },
    options,
  );
  const alternatives = new Map<string, Slot>();
  let common: Slot[] | undefined;
  const { seats } = slotContext;
  for (const { resourceId, schedule, capacity = 1 } of slotContext.resources) {
    const { slots: generated } =
      seats > capacity
        ? { slots: [] }
        : generateSlots(
            {
              schedule,
              bookingType: slotContext.bookingType,
              resourceIds: [resourceId],
              range,
              blocked: capacityBlockedRanges(
                blocked.get(resourceId) ?? [],
                capacity,
                seats,
                perResourceBudget,
              ),
              externalBusy: [],
              now: operation.now,
            },
            {
              maxRangeDays: engineMaxRangeDays,
              maxCandidates: perResourceBudget,
              maxIntervals: perResourceBudget,
              maxBusyRanges: perResourceBudget,
            },
          );

    let slots = includeSlot ? generated.filter(includeSlot) : generated;
    if (excludeBookingId === undefined && slotContext.bookingType.requiresConfirmation) {
      slots = slots.filter(
        ({ startsAt }) => !approvalWindowClosed(slotContext.bookingType, startsAt, operation.now),
      );
    }

    if (slotContext.selectOne) {
      for (const slot of slots) {
        const existing = alternatives.get(slot.startsAt);
        if (existing === undefined) {
          alternatives.set(slot.startsAt, slot);
        } else {
          existing.resourceIds.push(resourceId);
        }
      }
    } else if (common === undefined) {
      common = slots;
    } else {
      const endsByStart = new Map(slots.map(({ startsAt, endsAt }) => [startsAt, endsAt]));
      common = common.filter(({ startsAt, endsAt }) => endsByStart.get(startsAt) === endsAt);
    }
  }

  if (slotContext.selectOne) {
    const slots = [...alternatives.values()];
    // Canonical UTC timestamps have fixed-width fields, so lexical order is chronological.
    slots.sort((left, right) => {
      if (left.startsAt < right.startsAt) return -1;
      if (left.startsAt > right.startsAt) return 1;
      return 0;
    });
    return filterSlotsByBookingLimits(
      context,
      tenantId,
      slotContext.bookingType,
      slots,
      options,
      excludeBookingId,
    );
  }

  const resourceIds = slotContext.resources.map(({ resourceId }) => resourceId);
  const slots = (common ?? []).map((slot) => ({ ...slot, resourceIds: [...resourceIds] }));
  return filterSlotsByBookingLimits(
    context,
    tenantId,
    slotContext.bookingType,
    slots,
    options,
    excludeBookingId,
  );
}
