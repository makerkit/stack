import { createBlockReader, createStaffBlocks } from "./namespaces/blocks.ts";
import type { BlocksNamespace, StaffBlocksNamespace } from "./namespaces/blocks.ts";
import { runHookJobs } from "./internal/booking-hooks.ts";
import type { HookJob } from "./internal/booking-hooks.ts";
import type { BookingHooks } from "./hooks.ts";
import { validateOperationOptions } from "./internal/operation-options.ts";
import { validationError } from "./internal/validation.ts";
import { BookingError } from "@makerkit/booking-core";
import type { Clock, JsonObject } from "@makerkit/booking-core";
import type { BookingAdapter } from "./adapter.ts";
import {
  createServiceContext,
  snapshotConfiguration,
  validateTenantId,
} from "./internal/context.ts";
import { bindOperationScope, resolveOperationScope } from "./internal/operation-scope.ts";
import type { BookingMetadataInput, BookingMetadataOutput, MetadataSchemas } from "./metadata.ts";
import { createAvailabilityNamespace } from "./namespaces/availability.ts";
import type { AvailabilityNamespace } from "./namespaces/availability.ts";
import { createBookingTypesNamespace } from "./namespaces/booking-types.ts";
import type { BookingTypesNamespace } from "./namespaces/booking-types.ts";
import { createBookingsNamespace } from "./namespaces/bookings.ts";
import type { BookingsNamespace } from "./namespaces/bookings.ts";
import { createMaintenanceNamespace } from "./namespaces/maintenance.ts";
import type { MaintenanceNamespace } from "./namespaces/maintenance.ts";
import { createResourcesNamespace } from "./namespaces/resources.ts";
import type { ResourcesNamespace } from "./namespaces/resources.ts";
import { createSchedulesNamespace } from "./namespaces/schedules.ts";
import type { SchedulesNamespace } from "./namespaces/schedules.ts";
import type { OperationOptions } from "./options.ts";

type EmptyMetadataSchemas = Record<never, never>;

/** Booking service configuration, validated synchronously without I/O or clock reads. */
export interface BookingConfig<in out Tx = never, S extends MetadataSchemas = MetadataSchemas> {
  /** Adapter implementing contract major 1; required. */
  adapter: BookingAdapter<Tx>;
  /** Service clock, such as `fakeClock()` from `@makerkit/stack-kit/testing`. Defaults to the system clock. */
  clock?: Clock;
  /** Defaults to UUIDv7 with res/sch/btyp/bk/evt/blk prefixes and operation time.
   * A custom generator must never reuse an ID, even after deletion. */
  generateId?: (prefix: string) => string;
  /** Optional service guards. */
  limits?: {
    /** Maximum availability range in days. Defaults to 62. */
    maxRangeDays?: number;
  };
  /** Optional Standard Schema metadata validators; defaults to unvalidated JSON. */
  metadata?: S;
  /** Optional in-process booking policy and post-commit notifications. */
  hooks?: BookingHooks<BookingMetadataInput<S>, BookingMetadataOutput<S>>;
}

/** Tenant-scoped booking services with adapter and metadata types preserved. */
export interface BookingClient<
  in out Tx = never,
  MIn extends JsonObject = JsonObject,
  MOut extends JsonObject = JsonObject,
> {
  readonly tenantId: string;
  /**
   * Enables trusted scheduling options for this tenant and transaction only.
   * Call after staff authorization. Construct the options on the server.
   */
  staff(): {
    blocks: StaffBlocksNamespace<Tx>;
    availability: AvailabilityNamespace<Tx, true>;
    bookings: BookingsNamespace<Tx, MIn, MOut, true>;
  };
  blocks: BlocksNamespace<Tx>;
  resources: ResourcesNamespace<Tx>;
  schedules: SchedulesNamespace<Tx>;
  bookingTypes: BookingTypesNamespace<Tx>;
  availability: AvailabilityNamespace<Tx>;
  bookings: BookingsNamespace<Tx, MIn, MOut>;
  maintenance: MaintenanceNamespace<Tx>;
  /**
   * Returns a client for another tenant without I/O. Always returns a regular client.
   * Tenant IDs must be non-empty strings of at most 255 UTF-8 bytes.
   */
  forTenant(tenantId: string): BookingClient<Tx, MIn, MOut>;
  /**
   * Composes operations atomically, joining any existing scope. The adapter may rerun
   * the callback on transaction retries; perform external effects after completion.
   * Callback errors propagate unchanged. Callback clients expire with the handle.
   * Throws VALIDATION_FAILED when the adapter lacks transaction support.
   */
  transaction<T>(
    fn: (client: BookingClient<Tx, MIn, MOut>) => Promise<T>,
    options?: OperationOptions<Tx>,
  ): Promise<T>;
}

/**
 * A client of any adapter, for helpers such as test seeding that work with the memory,
 * PostgreSQL and Drizzle clients alike. `BookingClient` stays invariant in `Tx` so a
 * non-joining client can never be typed as accepting a transaction (ADR-0020); this alias
 * opts out of that check, so don't pass `{ transaction }` through it.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- `any` is the only Tx every invariant client is assignable to.
export type AnyBookingClient = BookingClient<any, JsonObject, JsonObject>;

/**
 * The tenant-agnostic booking service. There is no implicit tenant: take the tenant from
 * authenticated server context and call `forTenant` for each request.
 */
export interface BookingService<
  Tx = never,
  MIn extends JsonObject = JsonObject,
  MOut extends JsonObject = JsonObject,
> {
  /**
   * Returns the client for one tenant without I/O.
   * Tenant IDs must be non-empty strings of at most 255 UTF-8 bytes.
   */
  forTenant(tenantId: string): BookingClient<Tx, MIn, MOut>;
}

/** Creates the booking service, inferring transaction and booking metadata types. */
export function createBooking<Tx = never, S extends MetadataSchemas = EmptyMetadataSchemas>(
  config: BookingConfig<Tx, S>,
): BookingService<Tx, BookingMetadataInput<S>, BookingMetadataOutput<S>> {
  config = snapshotConfiguration(config);
  const context = createServiceContext(config);

  // Each tenant gets its own client; forTenant recurses so scoped clients can re-scope.
  const createClient = (
    tenantId: string,
    scope?: OperationOptions<Tx>,
    hookJobs?: HookJob[],
  ): BookingClient<Tx, BookingMetadataInput<S>, BookingMetadataOutput<S>> => {
    validateTenantId(tenantId);

    const scopedContext = scope === undefined ? context : bindOperationScope(context, scope);
    const service =
      hookJobs === undefined ? scopedContext : { ...scopedContext, hookJobs, hookRoot: context };

    return {
      tenantId,
      staff() {
        const staff = { ...service, staffScheduling: true as const };
        return {
          blocks: createStaffBlocks(staff, tenantId),
          availability: createAvailabilityNamespace(staff, tenantId),
          bookings: createBookingsNamespace<Tx, BookingMetadataInput<S>, BookingMetadataOutput<S>>(
            staff,
            tenantId,
          ),
        };
      },
      blocks: createBlockReader(service, tenantId),
      resources: createResourcesNamespace(service, tenantId),
      schedules: createSchedulesNamespace(service, tenantId),
      bookingTypes: createBookingTypesNamespace<Tx>(service, tenantId),
      availability: createAvailabilityNamespace<Tx>(service, tenantId),
      bookings: createBookingsNamespace<Tx, BookingMetadataInput<S>, BookingMetadataOutput<S>>(
        service,
        tenantId,
      ),
      maintenance: createMaintenanceNamespace<Tx>(service, tenantId),
      forTenant: (nextTenantId) => createClient(nextTenantId, scope, hookJobs),
      transaction: async (fn, options) => {
        const explicitScope = validateOperationOptions(context, options);
        const joinedScope = resolveOperationScope(scope, explicitScope);

        if (typeof fn !== "function") {
          throw validationError("invalid_input", fn, ["fn"]);
        }

        if (!context.adapter.transaction) {
          throw new BookingError("VALIDATION_FAILED", "Adapter does not support transactions", {
            details: { reason: "transaction_unsupported", value: context.adapter.id },
          });
        }

        if (joinedScope !== undefined) {
          // Only the adapter can authenticate a handle and check its lifetime.
          await context.adapter.read.resources.list({ tenantId, limit: 1 }, joinedScope);
          return fn(createClient(tenantId, joinedScope, hookJobs));
        }

        if (!context.hooks?.after) {
          return context.adapter.transaction(async (transaction) =>
            fn(createClient(tenantId, { transaction })),
          );
        }
        const committed = await context.adapter.transaction(async (transaction) => {
          const jobs: HookJob[] = [];
          const value = await fn(createClient(tenantId, { transaction }, jobs));
          return { value, jobs };
        });
        await runHookJobs(committed.jobs);
        return committed.value;
      },
    };
  };

  return { forTenant: (tenantId) => createClient(tenantId) };
}
