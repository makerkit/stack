import { nextWriteInstant } from "../../internal/clock.ts";
import { configurationResult, scheduleSnapshot } from "../../internal/configuration-result.ts";
import { BookingError } from "@makerkit/booking-core";
import { assertCommandSucceeded, invalidCommandResult } from "../../internal/command-result.ts";
import { configurationGuard, validateOperationOptions } from "../../internal/operation-options.ts";
import { assertIdentifier, snapshotInput, validationError } from "../../internal/validation.ts";
import { createOperationContext } from "../../internal/context.ts";
import { validateScheduleBudget, validateScheduleOverrides } from "./validation.ts";
import type { CommandResult } from "../../adapter.ts";
import type { Schedule } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { DeleteScheduleInput, SetScheduleOverridesInput } from "../../namespaces/schedules.ts";
import type { MutationOptions, OperationOptions } from "../../options.ts";

async function readSchedule<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  id: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Schedule> {
  const schedule = await context.adapter.read.schedules.get({ tenantId, id }, options);
  if (schedule === null) {
    throw new BookingError("NOT_FOUND", "Schedule not found");
  }

  return schedule;
}

/** Replaces submitted override dates atomically, guarded by the loaded schedule version. */
export async function setScheduleOverrides<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: SetScheduleOverridesInput,
  options?: MutationOptions<Tx>,
): Promise<Schedule> {
  input = snapshotInput(input);
  assertIdentifier(input.id, ["id"]);
  const overrides = validateScheduleOverrides(input.overrides);
  const checkVersion = configurationGuard(options);
  options = validateOperationOptions(context, options);

  const operation = createOperationContext(context, tenantId);
  const current = await readSchedule(context, tenantId, input.id, options);
  checkVersion(current);
  const replacedDates = new Set(overrides.map((override) => override.date));
  const retained = current.overrides.filter((override) => !replacedDates.has(override.date));
  validateScheduleBudget(current.rules, [...retained, ...overrides]);

  const updatedAt = nextWriteInstant(operation.now, current.updatedAt);
  // The command owns the merge; sending a full replacement could lose concurrent dates.
  const result = await context.adapter.execute(
    {
      type: "schedule.setOverrides",
      updatedAt: operation.now,
      tenantId,
      scheduleId: input.id,
      overrides,
      expectedVersion: current.version,
    },
    options,
  );
  assertCommandSucceeded(result);

  const stored = await context.adapter.read.schedules.get({ tenantId, id: input.id }, options);
  return configurationResult(stored, current.version + 1, () =>
    scheduleSnapshot({
      ...current,
      overrides: [...retained, ...overrides],
      updatedAt,
      version: current.version + 1,
    }),
  );
}

/** Deletes an unused schedule and returns its prior aggregate after command success. */
export async function deleteSchedule<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: DeleteScheduleInput,
  options?: MutationOptions<Tx>,
): Promise<Schedule> {
  input = snapshotInput(input);
  assertIdentifier(input.id, ["id"]);
  const checkVersion = configurationGuard(options);
  options = validateOperationOptions(context, options);

  const current = await readSchedule(context, tenantId, input.id, options);
  checkVersion(current);
  const result = await context.adapter.execute(
    { type: "schedule.delete", tenantId, scheduleId: input.id, expectedVersion: current.version },
    options,
  );
  let outcome: CommandResult;
  try {
    outcome = snapshotInput(result);
  } catch {
    throw invalidCommandResult();
  }

  if (outcome.ok === false && outcome.reason === "conflict") {
    throw validationError("schedule_in_use", input.id, ["id"]);
  }
  assertCommandSucceeded(outcome);

  return current;
}
