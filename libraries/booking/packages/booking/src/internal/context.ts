import { isClock, readClockMs, systemClock } from "./clock.ts";
import { snapshotHooks } from "./hook-config.ts";
import type { OperationOptions } from "../options.ts";
import type { HookJob } from "./booking-hooks.ts";
import type { BookingHooks } from "../hooks.ts";
import { assertIdentifier, snapshotInput, validationError } from "./validation.ts";
import { BookingError, fromEpochMs } from "@makerkit/booking-core";
import type { Clock, Instant, ValidationFailedReason } from "@makerkit/booking-core";
import { ADAPTER_CONTRACT_VERSION } from "../adapter.ts";
import type { BookingAdapter } from "../adapter.ts";
import type { BookingConfig } from "../create-booking.ts";
import type { MetadataSchemas } from "../metadata.ts";
import { generateId } from "./ids.ts";
import type { IdPrefix } from "./ids.ts";

/** Validated configuration shared by tenant clients, without reading the clock or adapter. */
export interface ServiceContext<Tx, S extends MetadataSchemas> {
  readonly adapter: BookingAdapter<Tx>;
  readonly staffScheduling?: true;
  readonly transactionBound?: true;
  readonly boundOptions?: OperationOptions<Tx>;
  readonly hooks: BookingHooks | undefined;
  readonly hookJobs?: HookJob[];
  readonly hookRoot?: ServiceContext<Tx, S>;
  readonly clock: Clock;
  readonly generateId: ((prefix: string) => string) | undefined;
  readonly maxRangeDays: number;
  readonly metadata: S | undefined;
}

/** One execution's immutable clock snapshot and IDs derived from that same instant. */
export interface OperationContext {
  readonly tenantId: string;
  readonly now: Instant;
  readonly nowMs: number;
  generateId(prefix: IdPrefix): string;
}

/** Snapshots configuration while preserving diagnostics for malformed config wrappers. */
export function snapshotConfiguration<T>(config: T): T {
  assertObject(config, "invalid_config");
  return snapshotInput(config);
}

/** Validates the factory configuration synchronously; performs no adapter or clock calls. */
export function createServiceContext<Tx, S extends MetadataSchemas>(
  config: BookingConfig<Tx, S>,
): ServiceContext<Tx, S> {
  config = snapshotConfiguration(config);
  assertObject(config.adapter, "invalid_adapter");

  if (config.adapter.contractVersion !== ADAPTER_CONTRACT_VERSION) {
    throw new BookingError("ADAPTER_ERROR", "Unsupported adapter contract major; expected 1");
  }

  if (config.clock !== undefined && !isClock(config.clock)) {
    throw configurationError("invalid_clock", config.clock);
  }

  if (config.generateId !== undefined && typeof config.generateId !== "function") {
    throw configurationError("invalid_generated_id", config.generateId);
  }

  if (config.limits !== undefined) {
    assertObject(config.limits, "invalid_limits");
    config.limits = snapshotInput(config.limits, ["limits"]);
  }

  const suppliedRangeDays = config.limits?.maxRangeDays;
  const maxRangeDays = suppliedRangeDays === undefined ? 62 : suppliedRangeDays;
  if (!Number.isSafeInteger(maxRangeDays) || maxRangeDays <= 0) {
    throw configurationError("invalid_max_range_days", maxRangeDays);
  }

  validateMetadataConfiguration(config.metadata);

  return {
    adapter: config.adapter,
    clock: config.clock ?? systemClock,
    generateId: config.generateId,
    maxRangeDays,
    metadata: config.metadata,
    hooks: snapshotHooks(config.hooks),
  };
}

/** Validates tenant scope without trimming or otherwise changing tenant identity. */
export function validateTenantId(tenantId: string): void {
  if (typeof tenantId !== "string" || tenantId.length === 0) {
    throw configurationError("empty_tenant_id", tenantId);
  }

  assertIdentifier(tenantId, ["tenantId"]);
}

/** Starts one operation execution; later guards, timestamps and IDs reuse this snapshot. */
export function createOperationContext<Tx, S extends MetadataSchemas>(
  context: ServiceContext<Tx, S>,
  tenantId: string,
): OperationContext {
  validateTenantId(tenantId);

  const nowMs = readClockMs(context.clock);
  const now = fromEpochMs(nowMs);

  return {
    tenantId,
    now,
    nowMs,
    generateId: (prefix) => generateId(prefix, nowMs, context.generateId),
  };
}

function validateMetadataConfiguration(metadata: unknown): void {
  if (metadata === undefined) {
    return;
  }

  assertObject(metadata, "invalid_metadata_schema");
  const schema = metadata.booking;
  if (schema === undefined) {
    return;
  }

  assertObject(schema, "invalid_metadata_schema");
  const standard = schema["~standard"];
  assertObject(standard, "invalid_metadata_schema");

  if (
    standard.version !== 1 ||
    typeof standard.vendor !== "string" ||
    typeof standard.validate !== "function"
  ) {
    throw configurationError("invalid_metadata_schema", schema);
  }
}

function assertObject(
  value: unknown,
  reason: ValidationFailedReason,
): asserts value is Record<string, unknown> {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw validationError("invalid_input", value);
  }

  if (typeof value !== "object" || value === null || isArray) {
    throw configurationError(reason, value);
  }
}

function configurationError(
  reason: ValidationFailedReason,
  value: unknown,
): BookingError<"VALIDATION_FAILED"> {
  let description: string;
  if (typeof value === "string") {
    description = value.slice(0, 64);
  } else if (typeof value === "number" && Number.isFinite(value)) {
    description = String(value);
  } else {
    description = value === null ? "null" : typeof value;
  }

  return new BookingError("VALIDATION_FAILED", "Invalid booking service configuration", {
    details: { reason, value: description },
  });
}
