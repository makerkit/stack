import type { JsonObject, Page, Resource } from "@makerkit/booking-core";
import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { MutationOptions, OperationOptions } from "../options.ts";
import { createResource, getResource, listResources } from "../services/resources/create-read.ts";
import { archiveResource, updateResource } from "../services/resources/update.ts";

/** Resource creation fields. */
export interface CreateResourceInput {
  /** Immutable simultaneous seat capacity, 1 to 32,767. Defaults to one. */
  capacity?: number;
  id?: string;
  kind: string;
  name: string;
  metadata?: JsonObject;
}

/** Resource lookup fields. */
export interface GetResourceInput {
  id: string;
}

/** Resource fields to update; null clears the default schedule. */
export interface UpdateResourceInput {
  id: string;
  kind?: string;
  name?: string;
  metadata?: JsonObject;
  defaultScheduleId?: string | null;
}

/** Resource archive fields. */
export interface ArchiveResourceInput {
  id: string;
}

/** Resource filters and pagination. */
export interface ListResourcesInput {
  kind?: string;
  cursor?: string;
  limit?: number;
}

/** IDs and slugs are limited to 255 UTF-8 bytes. Tenant-scoped resource operations. */
export interface ResourcesNamespace<in out Tx> {
  /** Creates an active resource with supplied metadata (default `{}`) and no default schedule; duplicate IDs fail with `VALIDATION_FAILED` / `entity_exists`. */
  create(input: CreateResourceInput, options?: OperationOptions<Tx>): Promise<Resource>;
  /** Gets a resource; throws `NOT_FOUND` if absent. */
  get(input: GetResourceInput, options?: OperationOptions<Tx>): Promise<Resource>;
  /** Patches supplied fields; null clears the default schedule unless an active booking type uses it (`VALIDATION_FAILED`/`schedule_required`). Stale writes throw `VERSION_CONFLICT`. */
  update(input: UpdateResourceInput, options?: MutationOptions<Tx>): Promise<Resource>;
  /** Archives without deleting data; throws `NOT_FOUND` if absent or `VERSION_CONFLICT` if stale. */
  archive(input: ArchiveResourceInput, options?: MutationOptions<Tx>): Promise<Resource>;
  /** Lists resources, including archived rows, in ID order; limit defaults to 50 (maximum 100). */
  list(input?: ListResourcesInput, options?: OperationOptions<Tx>): Promise<Page<Resource>>;
}

/** Creates resource services scoped to one tenant. */
export function createResourcesNamespace<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
): ResourcesNamespace<Tx> {
  return {
    create: async (input, options) => createResource(context, tenantId, input, options),
    get: async (input, options) => getResource(context, tenantId, input, options),
    update: async (input, options) => updateResource(context, tenantId, input, options),
    archive: async (input, options) => archiveResource(context, tenantId, input, options),
    list: async (input = {}, options) => listResources(context, tenantId, input, options),
  };
}
