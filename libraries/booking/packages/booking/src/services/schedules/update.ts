import { nextWriteInstant } from "../../internal/clock.ts";
import { configurationResult, scheduleSnapshot } from "../../internal/configuration-result.ts";
import { assertIdentifier, assertString, snapshotInput } from "../../internal/validation.ts";
import { assertCommandSucceeded } from "../../internal/command-result.ts";
import { configurationGuard, validateOperationOptions } from "../../internal/operation-options.ts";
import { BookingError } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import {
  validateScheduleBudget,
  validateScheduleRules,
  validateScheduleTimeZone,
} from "./validation.ts";
import type { Schedule } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { UpdateScheduleInput } from "../../namespaces/schedules.ts";
import type { MutationOptions } from "../../options.ts";

function validatePatch(
  input: UpdateScheduleInput,
): Partial<Pick<Schedule, "name" | "timeZone" | "rules">> {
  assertIdentifier(input.id, ["id"]);

  const patch: Partial<Pick<Schedule, "name" | "timeZone" | "rules">> = {};
  if (input.name !== undefined) {
    assertString(input.name, ["name"]);
    patch.name = input.name;
  }

  if (input.timeZone !== undefined) {
    patch.timeZone = validateScheduleTimeZone(input.timeZone);
  }

  if (input.rules !== undefined) {
    patch.rules = validateScheduleRules(input.rules);
  }

  return patch;
}

/** Updates supplied schedule fields using the loaded version, preserving the remaining aggregate. */
export async function updateSchedule<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: UpdateScheduleInput,
  options?: MutationOptions<Tx>,
): Promise<Schedule> {
  input = snapshotInput(input);
  const patch = validatePatch(input);
  const checkVersion = configurationGuard(options);
  options = validateOperationOptions(context, options);

  const operation = createOperationContext(context, tenantId);
  const current = await context.adapter.read.schedules.get({ tenantId, id: input.id }, options);
  if (current === null) {
    throw new BookingError("NOT_FOUND", "Schedule not found");
  }
  checkVersion(current);

  validateScheduleBudget(patch.rules ?? current.rules, current.overrides);

  // Guard the full aggregate so a concurrent upsert cannot be silently overwritten.
  const updatedAt = nextWriteInstant(operation.now, current.updatedAt);
  const result = await context.adapter.execute(
    {
      type: "schedule.upsert",
      tenantId,
      expectedVersion: current.version,
      schedule: { ...current, ...patch, updatedAt },
    },
    options,
  );
  assertCommandSucceeded(result);

  const stored = await context.adapter.read.schedules.get({ tenantId, id: input.id }, options);
  return configurationResult(stored, current.version + 1, () =>
    scheduleSnapshot({
      ...current,
      ...patch,
      updatedAt,
      version: current.version + 1,
    }),
  );
}
