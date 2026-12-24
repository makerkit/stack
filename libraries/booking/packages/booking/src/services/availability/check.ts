import { applySchedulingPolicy, readSchedulingOptions } from "../../internal/scheduling-policy.ts";
import { bookingLimitReached } from "../../internal/booking-limits.ts";
import { approvalWindowClosed, assertApprovalsSupported } from "../../internal/approvals.ts";
import { parseInstant } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import {
  isHistoricalRoundRobin,
  readSlotBlockedRanges,
  resolveSlotContext,
  validateSlotRequest,
} from "../../internal/slot-context.ts";
import { parseField, snapshotInput, validationError } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { AvailabilityNamespace } from "../../namespaces/availability.ts";
import { validateBookingDuration } from "../booking-types/create-read.ts";

/** Checks one candidate using listing's authorized configuration and stored conflict bounds. */
export function createAvailabilityCheck<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): AvailabilityNamespace<Tx, true>["check"] {
  return async (input, options) => {
    input = snapshotInput(input);
    const scheduling = readSchedulingOptions(context, options, "check");
    options = validateOperationOptions(context, options);
    const startsAt = parseField(input.startsAt, ["startsAt"], parseInstant);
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

    if (approvalWindowClosed(slotContext.bookingType, startsAt, operation.now)) {
      return { available: false, reason: "MIN_NOTICE_VIOLATION" };
    }

    isHistoricalRoundRobin(context, slotContext, input.resourceId, startsAt, operation.nowMs);
    const blocked = await readSlotBlockedRanges(
      context,
      tenantId,
      slotContext,
      { startsAt },
      options,
    );

    const result = validateSlotRequest(
      slotContext,
      blocked,
      startsAt,
      operation.now,
      context.maxRangeDays,
    );

    if (!result.valid) return { available: false, reason: result.code };
    if (
      await bookingLimitReached(context, tenantId, slotContext.bookingType, result.slot, options)
    ) {
      return { available: false, reason: "SLOT_UNAVAILABLE" };
    }

    return { available: true, reason: null };
  };
}
