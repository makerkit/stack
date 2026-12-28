import { parseInterval, toEpochMs, type IntervalMs } from "@makerkit/booking-core";
import type { ExternalBusyOptions } from "../options.ts";
import type { JsonObject } from "@makerkit/booking-core";
import type { ScheduleInput, SchedulingPolicy, StartedBookingOptions } from "../options.ts";
import { validateBookingDuration } from "../services/booking-types/create-read.ts";
import {
  validateScheduleBudget,
  validateScheduleOverrides,
  validateScheduleRules,
  validateScheduleTimeZone,
} from "../services/schedules/validation.ts";
import { assertAssignmentCount } from "./assignment-count.ts";
import type { SlotContext } from "./slot-context.ts";
import {
  parseField,
  snapshotArray,
  assertBoolean,
  assertIdentifier,
  snapshotInput,
  validationError,
  validateMinutes,
  type ValidationPath,
} from "./validation.ts";

export interface SchedulingOverrides extends StartedBookingOptions {
  externalBusy?: Map<string, IntervalMs[]>;
  policy?: SchedulingPolicy;
  placement?: "scheduled" | "manual";
  allowEnded?: boolean;
}

type Operation =
  | "list"
  | "listForReschedule"
  | "check"
  | "create"
  | "reschedule"
  | "cancel"
  | "hold"
  | "createRecurring"
  | "confirm"
  | "approve"
  | "reject";

function invalidOption(key: string) {
  return validationError("invalid_field", undefined, ["options", key]);
}

/** Detach server policy before any hook or I/O. Never forward these fields to the adapter. */
export function readSchedulingOptions(
  context: { readonly staffScheduling?: true },
  options: object | undefined,
  operation: Operation,
): SchedulingOverrides {
  // Ordinary clients may receive older form objects carrying arbitrary extra fields.
  if (context.staffScheduling !== true || options === undefined) return {};
  const fields = snapshotInput(options, ["options"]) as Omit<SchedulingOverrides, "externalBusy"> &
    ExternalBusyOptions;
  const { policy, placement, allowStarted, allowEnded } = fields;
  const result: SchedulingOverrides = {};
  const singleStart = operation === "create" || operation === "check" || operation === "reschedule";
  if ("draft" in fields && operation !== "list") throw invalidOption("draft");
  const { externalBusy } = fields;
  if ("externalBusy" in fields) {
    if (externalBusy === undefined) throw invalidOption("externalBusy");
    if (
      !singleStart &&
      !["list", "listForReschedule", "hold", "createRecurring"].includes(operation)
    )
      throw invalidOption("externalBusy");
    result.externalBusy = readBusy(externalBusy);
  }
  if (allowStarted !== undefined) {
    if (operation !== "cancel" && operation !== "reschedule" && operation !== "listForReschedule") {
      throw invalidOption("allowStarted");
    }
    assertBoolean(allowStarted, ["options", "allowStarted"]);
    result.allowStarted = allowStarted;
  }
  if (placement !== undefined) {
    if (!singleStart || (placement !== "scheduled" && placement !== "manual")) {
      throw invalidOption("placement");
    }
    result.placement = placement;
  }
  if (allowEnded !== undefined) {
    assertBoolean(allowEnded, ["options", "allowEnded"]);
    if (placement !== "manual" || (operation === "reschedule" && allowEnded && !allowStarted)) {
      throw invalidOption("allowEnded");
    }
    result.allowEnded = allowEnded;
  }
  if (policy !== undefined) {
    if (!singleStart && operation !== "list" && operation !== "listForReschedule") {
      throw invalidOption("policy");
    }
    result.policy = readPolicy(policy, placement === "manual");
  }
  return result;
}

function readBusy(input: NonNullable<ExternalBusyOptions["externalBusy"]>) {
  const path = ["options", "externalBusy"];
  const entries = Object.entries(snapshotInput(input, path));
  assertAssignmentCount(entries.length, path);
  const limit = Math.min(100_000, Math.floor(200_000 / entries.length));
  const busy = new Map<string, IntervalMs[]>();
  for (const [id, ranges] of entries) {
    assertIdentifier(id, path);
    const list = snapshotArray(ranges, [...path, id], (length) => {
      if (length > limit) throw validationError("busy_ranges_too_large", length, [...path, id]);
    });
    busy.set(
      id,
      list.map((item, index) => {
        const at = [...path, id, index];
        const interval = parseField(
          snapshotInput(item as (typeof ranges)[number], at),
          at,
          parseInterval,
        );
        return { startMs: toEpochMs(interval.startsAt), endMs: toEpochMs(interval.endsAt) };
      }),
    );
  }
  return busy;
}

function readPolicy(input: SchedulingPolicy, manual: boolean): SchedulingPolicy {
  const policy = snapshotInput(input, ["options", "policy"]);
  for (const key of Object.keys(policy)) {
    if (
      key !== "gapMinutes" &&
      key !== "durationMinutes" &&
      key !== "schedule" &&
      key !== "schedules"
    ) {
      throw invalidOption("policy");
    }
  }
  const { durationMinutes, gapMinutes, schedule, schedules } = policy;
  const fields: Pick<SchedulingPolicy, "durationMinutes" | "gapMinutes"> = {};
  if (gapMinutes !== undefined) {
    if (manual) throw invalidOption("policy");
    fields.gapMinutes = validateMinutes(gapMinutes, ["options", "policy", "gapMinutes"], {
      allowZero: true,
    });
  }
  if (durationMinutes !== undefined) {
    fields.durationMinutes = validateBookingDuration(durationMinutes, [
      "options",
      "policy",
      "durationMinutes",
    ]);
  }
  if (schedule !== undefined) {
    if (manual || schedules !== undefined) throw invalidOption("policy");
    return { ...fields, schedule: readSchedule(schedule, ["options", "policy", "schedule"]) };
  }
  if (schedules === undefined) return fields;
  if (manual) throw invalidOption("policy");

  const path = ["options", "policy", "schedules"];
  const entries = Object.entries(snapshotInput(schedules, path));
  assertAssignmentCount(entries.length, path);
  const normalized = entries.map(([id, hours]) => {
    assertIdentifier(id, path);
    return [id, readSchedule(hours, [...path, id])] as const;
  });
  return { ...fields, schedules: Object.fromEntries(normalized) };
}

function readSchedule(input: ScheduleInput, path: ValidationPath): ScheduleInput {
  const schedule = snapshotInput(input, path);
  const timeZone = validateScheduleTimeZone(schedule.timeZone, path);
  const rules = validateScheduleRules(schedule.rules, path);
  if (schedule.overrides === undefined) return { timeZone, rules };
  const overrides = validateScheduleOverrides(schedule.overrides, path);
  validateScheduleBudget(rules, overrides, path);
  return { timeZone, rules, overrides };
}

/** Keep the stored identities and versions for admission, replacing only the rules used by the engine. */
export function applySchedulingPolicy(
  context: SlotContext,
  { policy, placement, allowEnded, externalBusy }: SchedulingOverrides,
): SlotContext {
  if (externalBusy === undefined && policy === undefined && placement !== "manual") return context;
  const bookingType =
    policy?.durationMinutes === undefined
      ? context.bookingType
      : { ...context.bookingType, durationMinutes: policy.durationMinutes };
  const resources = context.resources.map((entry) => {
    const { resourceId } = entry;
    if (externalBusy !== undefined) {
      const ranges = externalBusy.get(resourceId);
      if (!ranges)
        throw validationError("resource_mismatch", resourceId, [
          "options",
          "externalBusy",
          resourceId,
        ]);
      entry = { ...entry, externalBusy: ranges };
    }
    let hours = policy?.schedule;
    if (policy?.schedules !== undefined) {
      if (!Object.hasOwn(policy.schedules, resourceId)) {
        // Membership can change after the first replay lookup. A twin may have already committed.
        throw validationError("resource_mismatch", resourceId, [
          "options",
          "policy",
          "schedules",
          resourceId,
        ]);
      }
      hours = policy.schedules[resourceId];
    }
    if (hours === undefined) return entry;
    return {
      ...entry,
      schedule: { ...entry.schedule, ...hours, overrides: hours.overrides ?? [] },
    };
  });
  const result = { ...context, bookingType, resources };
  if (policy?.gapMinutes !== undefined) {
    if (resources.some(({ capacity = 1 }) => capacity > 1)) {
      throw validationError("unsupported_capacity", undefined, ["options", "policy", "gapMinutes"]);
    }
    result.gapMinutes = policy.gapMinutes;
  }
  if (placement === "manual") result.manual = { allowEnded: allowEnded === true };
  return result;
}

/** Hours are replaceable configuration. Only caller decisions change the request identity. */
export function schedulingIdentity({
  policy,
  placement,
  allowStarted,
  allowEnded,
}: SchedulingOverrides): JsonObject {
  return {
    ...(policy?.durationMinutes === undefined
      ? {}
      : { policy: { durationMinutes: policy.durationMinutes } }),
    ...(placement === "manual" ? { placement } : {}),
    ...(allowStarted === true ? { allowStarted } : {}),
    ...(allowEnded === true ? { allowEnded } : {}),
  };
}
