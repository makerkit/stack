import { createExpireHolds } from "../services/maintenance/expire-holds.ts";
import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { InstantInput } from "@makerkit/booking-core";
import type { OperationOptions } from "../options.ts";
import { purgeExpiredIdempotencyKeys } from "../services/maintenance/purge.ts";

/** Inclusive expiry cutoff, capped at the current time. Omit to purge all expired claims. */
export interface PurgeExpiredIdempotencyKeysInput {
  before?: InstantInput;
}

/** Maximum due holds to examine, from 1 to 100, defaulting to 50. */
export interface ExpireHoldsInput {
  limit?: number;
}

/** Tenant-scoped maintenance operations. */
export interface MaintenanceNamespace<in out Tx> {
  /**
   * Records the expiry of one bounded batch of overdue holds. Their capacity is already free
   * from the deadline. Concurrent workers count only their own successful transitions.
   */
  expireHolds(
    input?: ExpireHoldsInput,
    options?: OperationOptions<Tx>,
  ): Promise<{ expired: number }>;
  /** Purges expired keys; throws `VALIDATION_FAILED`, `CONCURRENCY_RETRY_EXHAUSTED`, `SCHEMA_OUTDATED` or `ADAPTER_ERROR`. */
  purgeExpiredIdempotencyKeys(
    input?: PurgeExpiredIdempotencyKeysInput,
    options?: OperationOptions<Tx>,
  ): Promise<{ deletedCount: number }>;
}

/** Creates tenant-scoped maintenance services. */
export function createMaintenanceNamespace<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): MaintenanceNamespace<Tx> {
  return {
    expireHolds: createExpireHolds(context, tenantId),
    purgeExpiredIdempotencyKeys: async (input, options) =>
      purgeExpiredIdempotencyKeys(context, tenantId, input, options),
  };
}
