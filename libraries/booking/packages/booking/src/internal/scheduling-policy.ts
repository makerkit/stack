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
import { assertBoolean, assertIdentifier, snapshotInput, validationError } from "./validation.ts";

export interface SchedulingOverrides extends StartedBookingOptions {
  policy?: SchedulingPolicy;
  placement?: "scheduled" | "manual";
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
  options: object | undefined,
  operation: Operation,
): SchedulingOverrides {
  if (options === undefined) return {};
  const fields = snapshotInput(options, ["options"]) as SchedulingOverrides;
  const { policy, placement, allowStarted } = fields;
  const result: SchedulingOverrides = {};
  const singleStart = operation === "create" || operation === "check" || operation === "reschedule";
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
  if (policy !== undefined) {
    if (!singleStart && operation !== "list" && operation !== "listForReschedule") {
      throw invalidOption("policy");
    }
    result.policy = readPolicy(policy, placement === "manual");
  }
  return result;
}

function readPolicy(input: SchedulingPolicy, manual: boolean): SchedulingPolicy {
  const policy = snapshotInput(input, ["options", "policy"]);
  for (const key of Object.keys(policy)) {
    if (key !== "durationMinutes" && key !== "schedule" && key !== "schedules") {
      throw invalidOption("policy");
    }
  }
  const { durationMinutes, schedule, schedules } = policy;
  const duration =
    durationMinutes === undefined
      ? {}
      : { durationMinutes: validateBookingDuration(durationMinutes) };
  if (schedule !== undefined) {
    if (manual || schedules !== undefined) throw invalidOption("policy");
    return { ...duration, schedule: readSchedule(schedule) };
  }
  if (schedules === undefined) return duration;
  if (manual) throw invalidOption("policy");

  const path = ["options", "policy", "schedules"];
  const entries = Object.entries(snapshotInput(schedules, path));
  assertAssignmentCount(entries.length);
  const normalized = entries.map(([id, hours]) => {
    assertIdentifier(id, path);
    return [id, readSchedule(hours)] as const;
  });
  return { ...duration, schedules: Object.fromEntries(normalized) };
}

function readSchedule(input: ScheduleInput): ScheduleInput {
  const schedule = snapshotInput(input, ["options", "policy", "schedule"]);
  const timeZone = validateScheduleTimeZone(schedule.timeZone);
  const rules = validateScheduleRules(schedule.rules);
  if (schedule.overrides === undefined) return { timeZone, rules };
  const overrides = validateScheduleOverrides(schedule.overrides);
  validateScheduleBudget(rules, overrides);
  return { timeZone, rules, overrides };
}

/** Keep the stored identities and versions for admission, replacing only the rules used by the engine. */
export function applySchedulingPolicy(
  context: SlotContext,
  { policy, placement }: SchedulingOverrides,
): SlotContext {
  if (policy === undefined && placement !== "manual") return context;
  const bookingType =
    policy?.durationMinutes === undefined
      ? context.bookingType
      : { ...context.bookingType, durationMinutes: policy.durationMinutes };
  const resources = context.resources.map((entry) => {
    const { resourceId } = entry;
    let hours = policy?.schedule;
    if (policy?.schedules !== undefined) {
      if (!Object.hasOwn(policy.schedules, resourceId)) throw invalidOption("policy");
      hours = policy.schedules[resourceId];
    }
    if (hours === undefined) return entry;
    return {
      ...entry,
      schedule: { ...entry.schedule, ...hours, overrides: hours.overrides ?? [] },
    };
  });
  return { ...context, bookingType, resources, ...(placement === "manual" ? { placement } : {}) };
}

/** Hours are replaceable configuration. Only caller decisions change the request identity. */
export function schedulingIdentity({
  policy,
  placement,
  allowStarted,
}: SchedulingOverrides): JsonObject {
  return {
    ...(policy?.durationMinutes === undefined
      ? {}
      : { policy: { durationMinutes: policy.durationMinutes } }),
    ...(placement === "manual" ? { placement } : {}),
    ...(allowStarted === true ? { allowStarted } : {}),
  };
}
