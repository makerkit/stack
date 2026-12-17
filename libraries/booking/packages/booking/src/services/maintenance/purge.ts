import { parseInstant } from "@makerkit/booking-core";
import { invalidCommandResult } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import type { ServiceContext } from "../../internal/context.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { parseField, snapshotInput } from "../../internal/validation.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { PurgeExpiredIdempotencyKeysInput } from "../../namespaces/maintenance.ts";
import type { OperationOptions } from "../../options.ts";

/** Deletes tenant-local claims expiring at or before the normalized cutoff. */
export async function purgeExpiredIdempotencyKeys<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: PurgeExpiredIdempotencyKeysInput | undefined,
  options: OperationOptions<Tx> | undefined,
): Promise<{ deletedCount: number }> {
  const fields = snapshotInput(input === undefined ? {} : input);
  const operationOptions = validateOperationOptions(context, options);
  const operation = createOperationContext(context, tenantId);
  const requested =
    fields.before === undefined
      ? operation.now
      : parseField(fields.before, ["before"], parseInstant);

  // A cutoff can shorten a maintenance run, never a live key's replay window.
  const before = requested < operation.now ? requested : operation.now;
  const result = await context.adapter.execute(
    { type: "idempotency.purgeExpired", tenantId, before },
    operationOptions,
  );

  if (
    result?.ok !== true ||
    result.replayed !== false ||
    result.bookingId !== null ||
    !Number.isSafeInteger(result.affected) ||
    result.affected < 0
  ) {
    throw invalidCommandResult();
  }

  return { deletedCount: result.affected };
}
