import { BookingError } from "@makerkit/booking-core";
import type { Resource } from "@makerkit/booking-core";
import type { ServiceContext } from "./context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";

/** Loads a tenant-local resource or reports the common missing entity error. */
export async function readResource<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
  id: string,
  options: OperationOptions<Tx> | undefined,
): Promise<Resource> {
  const resource = await context.adapter.read.resources.get({ tenantId, id }, options);
  if (resource === null) {
    throw new BookingError("NOT_FOUND", "Resource not found");
  }

  return resource;
}
