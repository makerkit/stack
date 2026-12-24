import {
  assertArray,
  assertBoolean,
  assertIdentifier,
  assertInput,
  assertString,
  parseField,
  snapshotArray,
  snapshotInput,
  validationError,
} from "../../internal/validation.ts";
import { parsePlainDate, parseTimeZone, parseWallTime } from "@makerkit/booking-core";
import type { DateOverride, WallTimeInterval, Weekday, WeeklyRule } from "@makerkit/booking-core";
import type { ValidationPath } from "../../internal/validation.ts";
import type { CreateScheduleInput } from "../../namespaces/schedules.ts";
import { DEFAULT_MAX_EXPANSION_INTERVALS } from "@makerkit/booking-core";

// Matches core's default expansion budget, which is not currently a public export.
const MAX_SUPPLIED_INTERVALS = DEFAULT_MAX_EXPANSION_INTERVALS;

/** Rejects schedules whose final aggregate exceeds the supplied-interval budget. */
export function validateScheduleBudget(
  rules: WeeklyRule[],
  overrides: DateOverride[],
  prefix: ValidationPath = [],
): void {
  let count = rules.length;
  for (const override of overrides) {
    count += override.intervals.length;
  }

  assertIntervalBudget(count, [...prefix, "overrides"]);
}

function assertIntervalBudget(count: number, path: ValidationPath): void {
  if (count > MAX_SUPPLIED_INTERVALS) {
    throw validationError("expansion_too_large", count, path);
  }
}

function parseScheduleInterval(value: unknown, path: ValidationPath): WallTimeInterval {
  value = snapshotInput(value, path);
  assertInput(value, path);

  const start = parseField(value.start as string, [...path, "start"], parseWallTime);
  const end = parseField(value.end as string, [...path, "end"], (time) =>
    parseWallTime(time, { allowEndOfDay: true }),
  );

  if (end <= start) {
    const reason = end === start ? "empty_interval" : "invalid_interval";
    throw validationError(reason, value, path);
  }

  return { start, end };
}

/** Validates and detaches weekly rules, preserving core wall-time parser reasons. */
export function validateScheduleRules(value: unknown, prefix: ValidationPath = []): WeeklyRule[] {
  const field = [...prefix, "rules"];
  value = snapshotArray(value, field);
  assertArray(value, field);
  assertIntervalBudget(value.length, field);

  return Array.from(value, (rule: unknown, index) => {
    const path = [...field, index];
    rule = snapshotInput(rule, path);
    assertInput(rule, path);

    const weekday = rule.weekday;
    if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      throw validationError("invalid_weekday", weekday, [...path, "weekday"]);
    }

    return { weekday: weekday as Weekday, ...parseScheduleInterval(rule, path) };
  });
}

/** Validates override dates and intervals; empty intervals represent a closed date. */
export function validateScheduleOverrides(
  value: unknown,
  prefix: ValidationPath = [],
): DateOverride[] {
  const field = [...prefix, "overrides"];
  value = snapshotArray(value, field);
  assertArray(value, field);
  const dates = new Set<string>();
  let intervalCount = 0;

  return Array.from(value, (override: unknown, index) => {
    const path = [...field, index];
    override = snapshotInput(override, path);
    assertInput(override, path);

    const date = parseField(override.date as string, [...path, "date"], parsePlainDate);
    if (dates.has(date)) {
      throw validationError("duplicate_override_date", date, [...path, "date"]);
    }
    dates.add(date);

    const entries = snapshotArray(override.intervals, [...path, "intervals"]);
    intervalCount += entries.length;
    assertIntervalBudget(intervalCount, field);

    const intervals = Array.from(entries, (interval: unknown, intervalIndex) =>
      parseScheduleInterval(interval, [...path, "intervals", intervalIndex]),
    );

    return { date, intervals };
  });
}

/** Validates an IANA schedule zone with a field-specific diagnostic. */
export function validateScheduleTimeZone(value: string, prefix: ValidationPath = []): string {
  return parseField(value, [...prefix, "timeZone"], parseTimeZone);
}

/** Validates creation fields before any resource lookup or command dispatch. */
export function validateScheduleCreation(input: CreateScheduleInput) {
  assertString(input.name, ["name"]);

  if (input.resourceId !== undefined) {
    assertIdentifier(input.resourceId, ["resourceId"]);
  }

  if (input.isDefault !== undefined) {
    assertBoolean(input.isDefault, ["isDefault"]);
  }

  if (input.isDefault === true && input.resourceId === undefined) {
    throw validationError("resource_required", input.isDefault, ["isDefault"]);
  }

  const rules = validateScheduleRules(input.rules);
  const overrides = validateScheduleOverrides(input.overrides === undefined ? [] : input.overrides);
  validateScheduleBudget(rules, overrides);

  return {
    resourceId: input.resourceId ?? null,
    name: input.name,
    timeZone: validateScheduleTimeZone(input.timeZone),
    rules,
    overrides,
  };
}
