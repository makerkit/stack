import { configurationResult } from "../../internal/configuration-result.ts";
import { readResource } from "../../internal/read-resource.ts";
import {
  assertIdentifier,
  assertString,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import {
  assertCommandSucceeded,
  assertNoConfigurationConflict,
} from "../../internal/command-result.ts";
import { configurationGuard, validateOperationOptions } from "../../internal/operation-options.ts";
import { BookingError } from "@makerkit/booking-core";
import { createOperationContext } from "../../internal/context.ts";
import { validateMetadata } from "../../internal/metadata.ts";
import type { Resource } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type { ArchiveResourceInput, UpdateResourceInput } from "../../namespaces/resources.ts";
import type { MutationOptions, OperationOptions } from "../../options.ts";

function validatePatch(input: UpdateResourceInput): Partial<Resource> {
  assertIdentifier(input.id, ["id"]);
  if ("capacity" in input)
    throw validationError("immutable_capacity", input.capacity, ["capacity"]);

  const patch: Partial<Resource> = {};
  if (input.kind !== undefined) {
    assertString(input.kind, ["kind"]);
    patch.kind = input.kind;
  }

  if (input.name !== undefined) {
    assertString(input.name, ["name"]);
    patch.name = input.name;
  }

  if (input.metadata !== undefined) {
    patch.metadata = validateMetadata(input.metadata);
  }

  if (input.defaultScheduleId !== undefined) {
    if (input.defaultScheduleId !== null) {
      assertIdentifier(input.defaultScheduleId, ["defaultScheduleId"]);
    }

    patch.defaultScheduleId = input.defaultScheduleId;
  }

  return patch;
}

async function validateDefaultSchedule<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  resourceId: string,
  scheduleId: string,
  options: OperationOptions<Tx> | undefined,
): Promise<void> {
  const schedule = await context.adapter.read.schedules.get({ tenantId, id: scheduleId }, options);
  if (schedule === null) {
    throw new BookingError("NOT_FOUND", "Default schedule not found");
  }

  if (schedule.resourceId !== null && schedule.resourceId !== resourceId) {
    throw validationError("schedule_resource_mismatch", scheduleId, ["defaultScheduleId"]);
  }
}

function defaultScheduleRequired(resourceId: string): BookingError<"VALIDATION_FAILED"> {
  return validationError("schedule_required", resourceId, ["defaultScheduleId"]);
}

async function persistResource<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  current: Resource,
  patch: Partial<Resource>,
  now: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Resource> {
  const { version, ...fields } = current;
  const result = await context.adapter.execute(
    {
      type: "resource.upsert",
      tenantId,
      resource: { ...fields, ...patch, updatedAt: now },
      expectedVersion: version,
    },
    options,
  );

  // Only clearing a default can conflict; any other conflict is a malformed result.
  if (current.defaultScheduleId !== null && patch.defaultScheduleId === null) {
    assertNoConfigurationConflict(result, () => defaultScheduleRequired(current.id));
  }
  assertCommandSucceeded(result);

  // Hydration must share the write's transaction to observe its persisted version.
  const persisted = await context.adapter.read.resources.get({ tenantId, id: current.id }, options);
  return configurationResult(persisted, version + 1, () => ({
    ...fields,
    ...patch,
    updatedAt: now,
    version: version + 1,
  }));
}

/** Patches supplied resource fields using the loaded version; stale writes are never retried. */
export async function updateResource<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: UpdateResourceInput,
  options?: MutationOptions<Tx>,
): Promise<Resource> {
  input = snapshotInput(input);
  const patch = validatePatch(input);
  const checkVersion = configurationGuard(options);
  const adapterOptions = validateOperationOptions(context, options);
  const operation = createOperationContext(context, tenantId);
  const current = await readResource(context, tenantId, input.id, adapterOptions);
  checkVersion(current);

  if (typeof patch.defaultScheduleId === "string") {
    await validateDefaultSchedule(
      context,
      tenantId,
      current.id,
      patch.defaultScheduleId,
      adapterOptions,
    );
  }

  return persistResource(context, tenantId, current, patch, operation.now, adapterOptions);
}

/** Archives a resource without deleting its data, guarded by the loaded version. */
export async function archiveResource<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
  input: ArchiveResourceInput,
  options?: MutationOptions<Tx>,
): Promise<Resource> {
  input = snapshotInput(input);
  assertIdentifier(input.id, ["id"]);

  const checkVersion = configurationGuard(options);
  const adapterOptions = validateOperationOptions(context, options);
  const operation = createOperationContext(context, tenantId);
  const current = await readResource(context, tenantId, input.id, adapterOptions);
  checkVersion(current);

  if (current.archivedAt !== null) {
    return current;
  }

  return persistResource(
    context,
    tenantId,
    current,
    { archivedAt: operation.now },
    operation.now,
    adapterOptions,
  );
}
