import { nextWriteInstant } from "../../internal/clock.ts";
import { configurationResult, scheduleSnapshot } from "../../internal/configuration-result.ts";
import {
  BookingError,
  DEFAULT_MAX_EXPANSION_INTERVALS,
  parsePlainDate,
} from "@makerkit/booking-core";
import { assertCommandSucceeded } from "../../internal/command-result.ts";
import { createOperationContext } from "../../internal/context.ts";
import { configurationGuard, validateOperationOptions } from "../../internal/operation-options.ts";
import {
  assertIdentifier,
  parseField,
  snapshotArray,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import type { Schedule } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { RemoveScheduleOverridesInput } from "../../namespaces/schedules.ts";
import type { MutationOptions } from "../../options.ts";

function validateDates(value: unknown): Set<string> {
  const dates = snapshotArray(value, ["dates"]);
  if (dates.length > DEFAULT_MAX_EXPANSION_INTERVALS) {
    throw validationError("expansion_too_large", dates.length, ["dates"]);
  }

  return new Set(
    dates.map((date, index) => parseField(date as string, ["dates", index], parsePlainDate)),
  );
}

/** Restores weekly inheritance on selected dates using the existing aggregate version guard. */
export async function removeScheduleOverrides<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: RemoveScheduleOverridesInput,
  options?: MutationOptions<Tx>,
): Promise<Schedule> {
  input = snapshotInput(input);
  assertIdentifier(input.id, ["id"]);
  const dates = validateDates(input.dates);
  const checkVersion = configurationGuard(options);
  options = validateOperationOptions(context, options);

  const operation = createOperationContext(context, tenantId);
  const current = await context.adapter.read.schedules.get({ tenantId, id: input.id }, options);
  if (current === null) {
    throw new BookingError("NOT_FOUND", "Schedule not found");
  }
  checkVersion(current);

  // Guard the whole aggregate: an interleaved schedule edit must fail instead of losing dates.
  const updatedAt = nextWriteInstant(operation.now, current.updatedAt);
  const result = await context.adapter.execute(
    {
      type: "schedule.upsert",
      tenantId,
      expectedVersion: current.version,
      schedule: {
        ...current,
        overrides: current.overrides.filter((override) => !dates.has(override.date)),
        updatedAt,
      },
    },
    options,
  );
  assertCommandSucceeded(result);

  const stored = await context.adapter.read.schedules.get({ tenantId, id: input.id }, options);
  return configurationResult(stored, current.version + 1, () =>
    scheduleSnapshot({
      ...current,
      overrides: current.overrides.filter((override) => !dates.has(override.date)),
      updatedAt,
      version: current.version + 1,
    }),
  );
}
