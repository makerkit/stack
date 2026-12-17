import { configurationResult } from "../../internal/configuration-result.ts";
import { assertCapacitySupported, normalizeSeatCount } from "../../internal/capacity.ts";
import { readResource } from "../../internal/read-resource.ts";
import { assertIdentifier, assertString, snapshotInput } from "../../internal/validation.ts";
import { assertCommandSucceeded } from "../../internal/command-result.ts";
import { validateOperationOptions } from "../../internal/operation-options.ts";
import { createOperationContext } from "../../internal/context.ts";
import { validateMetadata } from "../../internal/metadata.ts";
import { validatePagination } from "../../internal/pagination.ts";
import type { Page, Resource } from "@makerkit/booking-core";
import type { ServiceContext } from "../../internal/context.ts";
import type { MetadataSchemas } from "../../metadata.ts";
import type {
  CreateResourceInput,
  GetResourceInput,
  ListResourcesInput,
} from "../../namespaces/resources.ts";
import type { OperationOptions } from "../../options.ts";

/** Creates an insert-only resource and reads back its adapter-assigned version and defaults. */
export async function createResource<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
  input: CreateResourceInput,
  options?: OperationOptions<Tx>,
): Promise<Resource> {
  input = snapshotInput(input);
  assertString(input.kind, ["kind"]);
  assertString(input.name, ["name"]);
  if (input.id !== undefined) {
    assertIdentifier(input.id, ["id"]);
  }

  const capacity = normalizeSeatCount(input.capacity, "capacity");
  assertCapacitySupported(context, "capacity", capacity);
  const metadata = validateMetadata(input.metadata);
  const adapterOptions = validateOperationOptions(context, options);
  const operation = createOperationContext(context, tenantId);
  const id = input.id ?? operation.generateId("res");
  const resource: Omit<Resource, "version"> = {
    id,
    tenantId,
    kind: input.kind,
    ...(capacity === 1 ? {} : { capacity }),
    name: input.name,
    metadata,
    defaultScheduleId: null,
    archivedAt: null,
    createdAt: operation.now,
    updatedAt: operation.now,
  };

  const result = await context.adapter.execute(
    { type: "resource.upsert", tenantId, resource, expectedVersion: 0 },
    adapterOptions,
  );

  assertCommandSucceeded(result, id);

  // Hydrate in the same transaction so uncommitted inserts are visible.
  const persisted = await context.adapter.read.resources.get({ tenantId, id }, adapterOptions);
  return configurationResult(persisted, 1, () => ({ ...resource, version: 1 }));
}

/** Gets a resource using the client's tenant and the caller's transaction scope. */
export async function getResource<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
  input: GetResourceInput,
  options?: OperationOptions<Tx>,
): Promise<Resource> {
  input = snapshotInput(input);
  assertIdentifier(input.id, ["id"]);

  const adapterOptions = validateOperationOptions(context, options);
  createOperationContext(context, tenantId);

  return readResource(context, tenantId, input.id, adapterOptions);
}

/** Lists all resource states with validated pagination and opaque adapter cursors. */
export async function listResources<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
  input: ListResourcesInput,
  options?: OperationOptions<Tx>,
): Promise<Page<Resource>> {
  input = snapshotInput(input);
  const pagination = validatePagination(input);
  if (input.kind !== undefined) {
    assertString(input.kind, ["kind"]);
  }

  const adapterOptions = validateOperationOptions(context, options);
  createOperationContext(context, tenantId);

  return context.adapter.read.resources.list(
    {
      tenantId,
      ...pagination,
      ...(input.kind === undefined ? {} : { kind: input.kind }),
    },
    adapterOptions,
  );
}
