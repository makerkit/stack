import type {
  DateOverride,
  Page,
  PlainDateString,
  Schedule,
  TimeZone,
  WeeklyRule,
} from "@makerkit/booking-core";
import { createSchedulesNamespace as createScheduleConfiguration } from "../services/schedules/create-read.ts";
import { deleteSchedule, setScheduleOverrides } from "../services/schedules/overrides-delete.ts";
import { removeScheduleOverrides } from "../services/schedules/remove-overrides.ts";
import type { ServiceContext } from "../internal/context.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { MutationOptions, OperationOptions } from "../options.ts";

/** Schedule creation fields; omitting resourceId creates a shared schedule (ADR-0017). */
export interface CreateScheduleInput {
  resourceId?: string;
  name: string;
  timeZone: TimeZone;
  rules: WeeklyRule[];
  overrides?: DateOverride[];
  /** Sets the resource's defaultScheduleId; requires resourceId. */
  isDefault?: boolean;
}

/** Schedule lookup fields. */
export interface GetScheduleInput {
  id: string;
}

/** Schedule fields to update. */
export interface UpdateScheduleInput {
  id: string;
  name?: string;
  timeZone?: TimeZone;
  rules?: WeeklyRule[];
}

/** Schedule deletion fields. */
export interface DeleteScheduleInput {
  id: string;
}

/** Schedule overrides to replace by date. */
export interface SetScheduleOverridesInput {
  id: string;
  overrides: DateOverride[];
}

/** Override dates to remove, restoring the schedule's weekly rules on those local dates. */
export interface RemoveScheduleOverridesInput {
  id: string;
  /** At most 100,000 dates. Repeated dates and dates without overrides are harmless. */
  dates: PlainDateString[];
}

/** Schedule filters and pagination. */
export interface ListSchedulesInput {
  resourceId?: string;
  shared?: boolean;
  cursor?: string;
  limit?: number;
}

/** IDs and slugs are limited to 255 UTF-8 bytes. Schedule writes reject more than 100,000 total weekly rules and override intervals with `VALIDATION_FAILED/expansion_too_large` at `["overrides"]`. Tenant-scoped schedule operations. */
export interface SchedulesNamespace<in out Tx> {
  /** Creates insert-only with a sch ID; overrides default to []. isDefault atomically sets the resource default. */
  create(input: CreateScheduleInput, options?: OperationOptions<Tx>): Promise<Schedule>;
  /** Gets a schedule; throws `NOT_FOUND` if absent. */
  get(input: GetScheduleInput, options?: OperationOptions<Tx>): Promise<Schedule>;
  /** Updates supplied fields, preserving overrides and ownership; concurrent changes throw `VERSION_CONFLICT`. */
  update(input: UpdateScheduleInput, options?: MutationOptions<Tx>): Promise<Schedule>;
  /** Returns the deleted version. Concurrent edits cause `VERSION_CONFLICT`. Referenced schedules fail with `VALIDATION_FAILED/schedule_in_use`. */
  delete(input: DeleteScheduleInput, options?: MutationOptions<Tx>): Promise<Schedule>;
  /** Replaces submitted dates, retaining others; empty intervals close a day. Concurrent changes throw `VERSION_CONFLICT`. */
  setOverrides(input: SetScheduleOverridesInput, options?: MutationOptions<Tx>): Promise<Schedule>;
  /** Removes selected dates, restoring weekly inheritance and retaining other overrides. Every successful call increments the version, including empty dates. Concurrent changes throw `VERSION_CONFLICT`. */
  removeOverrides(
    input: RemoveScheduleOverridesInput,
    options?: MutationOptions<Tx>,
  ): Promise<Schedule>;
  /** Lists schedules in ID order; resourceId and shared intersect. Limit defaults to 50, maximum 100. */
  list(input?: ListSchedulesInput, options?: OperationOptions<Tx>): Promise<Page<Schedule>>;
}

/** Creates tenant-scoped schedule configuration, override and deletion services. */
export function createSchedulesNamespace<Tx>(
  context: ServiceContext<Tx, MetadataSchemas>,
  tenantId: string,
): SchedulesNamespace<Tx> {
  return {
    ...createScheduleConfiguration(context, tenantId),
    setOverrides: async (input, options) => setScheduleOverrides(context, tenantId, input, options),
    removeOverrides: async (input, options) =>
      removeScheduleOverrides(context, tenantId, input, options),
    delete: async (input, options) => deleteSchedule(context, tenantId, input, options),
  };
}
