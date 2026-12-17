import { afterBooking, assertAfterHookScope } from "../../internal/booking-hooks.ts";
import { bookingMutationResult, invalidCommandResult } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { assertHoldsSupported } from "../../internal/holds.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { snapshotInput, validationError } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { MaintenanceNamespace } from "../../namespaces/maintenance.ts";

export function createExpireHolds<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): MaintenanceNamespace<Tx>["expireHolds"] {
  return async (input, options) => {
    input = input === undefined ? {} : snapshotInput(input);
    const operationOptions = validateOperationOptions(context, options);
    const listDueHolds = assertHoldsSupported(context);
    const { adapter } = context;

    const limit = input.limit === undefined ? 50 : input.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw validationError("out_of_range", limit, ["limit"]);
    }

    assertAfterHookScope(context, "booking.expired", operationOptions);
    const operation = createOperationContext(context, tenantId);
    const result = await listDueHolds({ tenantId, limit }, operationOptions);
    const holds = result?.holds;
    if (!Array.isArray(holds) || holds.length > limit) throw invalidCommandResult();
    const ids = new Set<string>();
    for (const hold of holds) {
      if (
        typeof hold?.id !== "string" ||
        hold.id.length === 0 ||
        !Number.isSafeInteger(hold.version) ||
        hold.version < 1 ||
        ids.has(hold.id)
      )
        throw invalidCommandResult();
      ids.add(hold.id);
    }

    let expired = 0;
    for (const hold of holds) {
      const rawOutcome = await adapter.execute(
        {
          type: "booking.setStatus",
          holdAction: "expire",
          tenantId,
          bookingId: hold.id,
          expectedVersion: hold.version,
          idempotency: null,
          status: "expired",
          blocking: false,
          cancellation: null,
          event: {
            id: operation.generateId("evt"),
            tenantId,
            bookingId: hold.id,
            type: "expired",
            at: operation.now,
            payload: { v: 1 },
          },
        },
        operationOptions,
      );
      let outcome: typeof rawOutcome;
      try {
        outcome = snapshotInput(rawOutcome);
      } catch {
        throw invalidCommandResult();
      }
      if (
        outcome.ok === false &&
        (outcome.reason === "not_found" ||
          outcome.reason === "version_mismatch" ||
          outcome.reason === "hold_not_due")
      )
        continue;
      const { id, replayed } = bookingMutationResult(outcome);
      if (id !== hold.id || replayed) throw invalidCommandResult();
      expired++;
      await afterBooking(context, "booking.expired", tenantId, () =>
        (context.hookRoot ?? context).adapter.read.bookings.get({ tenantId, id }),
      );
    }

    return { expired };
  };
}
