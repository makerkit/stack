import { Temporal } from "../internal/temporal.ts";
import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import type { MsRange } from "../intervals/merge.ts";
import { toEpochMs } from "../time/instant.ts";
import { parseInterval } from "../time/interval.ts";
import { parsePlainDate, parseWallTime } from "../time/local.ts";
import { timeValidationError } from "../time/validation.ts";
import { parseTimeZone } from "../time/zone.ts";
import type { DateOverride, Schedule, Weekday, WeeklyRule } from "../types/entities.ts";
import type { InstantInput, TimeZone, WallTimeInterval } from "../types/time.ts";

/** Default budget of supplied and projected schedule intervals per expansion. */
export const DEFAULT_MAX_EXPANSION_INTERVALS = 100_000;

/** Internal validated definition, with independently owned collections and elapsed-time limits. */
export interface PreparedScheduleExpansion {
  timeZone: TimeZone;
  range: MsRange;
  rules: WeeklyRule[];
  overrides: DateOverride[];
  limits: { maxRangeDays: number; maxIntervals: number };
}

type ExpansionValidationReason =
  | "invalid_schedule"
  | "invalid_rule"
  | "invalid_override"
  | "invalid_weekday"
  | "duplicate_override_date"
  | "invalid_expansion_limit"
  | "range_too_large"
  | "expansion_too_large";

const invalid = createInvalidInputError<ExpansionValidationReason>(
  "Invalid schedule expansion input",
);

function limit(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw invalid("invalid_expansion_limit", value);
  }
  return value;
}

function wallInterval(
  value: unknown,
  reason: "invalid_rule" | "invalid_override",
): WallTimeInterval {
  if (!isRecord(value)) {
    throw invalid(reason, value);
  }

  const start = parseWallTime(value.start as string);
  const end = parseWallTime(value.end as string, { allowEndOfDay: true });

  if (end <= start) {
    throw timeValidationError(
      end === start ? "empty_interval" : "invalid_interval",
      `${start}/${end}`,
      "Wall interval start must precede its end",
    );
  }

  return {
    start,
    end,
  };
}

type ExpansionInput = {
  schedule: Pick<Schedule, "timeZone" | "rules" | "overrides">;
  range: { from: InstantInput; to: InstantInput };
};

type ExpansionOptions = { maxRangeDays?: number; maxIntervals?: number };

type Limits = PreparedScheduleExpansion["limits"];

function parseLimits(options: ExpansionOptions | undefined): Limits {
  if (options !== undefined && !isRecord(options)) {
    throw invalid("invalid_expansion_limit", options);
  }

  return {
    maxRangeDays: limit(options?.maxRangeDays, 62),
    maxIntervals: limit(options?.maxIntervals, DEFAULT_MAX_EXPANSION_INTERVALS),
  };
}

function readSchedule(input: ExpansionInput): ExpansionInput["schedule"] {
  if (!isRecord(input) || !isRecord(input.schedule)) {
    throw invalid("invalid_schedule", input);
  }

  const schedule = input.schedule;
  if (!Array.isArray(schedule.rules) || !Array.isArray(schedule.overrides)) {
    throw invalid("invalid_schedule", schedule);
  }

  return schedule;
}

function paddedLocalDate(epochMs: number, timeZone: TimeZone, padding: number): string {
  const date = Temporal.Instant.fromEpochMilliseconds(epochMs)
    .toZonedDateTimeISO(timeZone)
    .toPlainDate();

  return date.add({ days: padding }).toString();
}

/** Counts all rules, but only overrides that can contribute to the padded query. */
function assertSuppliedSizeWithinBudget(
  rules: unknown[],
  overrides: unknown[],
  maxIntervals: number,
  range: MsRange,
  timeZone: TimeZone,
): void {
  if (rules.length > maxIntervals) {
    throw invalid("expansion_too_large", rules.length);
  }

  const firstDate = paddedLocalDate(range.startMs, timeZone, -1);
  const lastDate = paddedLocalDate(range.endMs, timeZone, 1);

  let suppliedIntervals = rules.length;
  let suppliedDates = 0;

  for (const override of overrides) {
    if (!isRecord(override) || !Array.isArray(override.intervals)) {
      throw invalid("invalid_override", override);
    }

    const date = parsePlainDate(override.date as string);
    if (date < firstDate || date > lastDate) continue;

    suppliedDates += 1;
    suppliedIntervals += override.intervals.length;
    const suppliedSize = Math.max(suppliedDates, suppliedIntervals);
    if (suppliedSize > maxIntervals) {
      throw invalid("expansion_too_large", suppliedSize);
    }
  }
}

function parseQueryRange(range: ExpansionInput["range"], maxRangeDays: number): MsRange {
  if (!isRecord(range)) {
    throw timeValidationError("invalid_interval", range, "Expected a query range object");
  }

  const interval = parseInterval({ startsAt: range.from, endsAt: range.to });
  const startMs = toEpochMs(interval.startsAt);
  const endMs = toEpochMs(interval.endsAt);

  if (endMs - startMs > maxRangeDays * 86_400_000) {
    throw invalid("range_too_large", endMs - startMs);
  }

  return { startMs, endMs };
}

function parseRule(rule: unknown): WeeklyRule {
  if (!isRecord(rule)) throw invalid("invalid_rule", rule);

  const weekday = rule.weekday;
  if (typeof weekday !== "number" || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
    throw invalid("invalid_weekday", weekday);
  }

  return { weekday: weekday as Weekday, ...wallInterval(rule, "invalid_rule") };
}

/** Element shapes were already checked by `assertSuppliedSizeWithinBudget`. */
function parseOverrides(overrides: DateOverride[]): DateOverride[] {
  const seenDates = new Set<string>();

  return overrides.map((override): DateOverride => {
    const date = parsePlainDate(override.date);

    if (seenDates.has(date)) throw invalid("duplicate_override_date", date);
    seenDates.add(date);

    return {
      date,
      intervals: Array.from(override.intervals, (value: unknown) =>
        wallInterval(value, "invalid_override"),
      ),
    };
  });
}

/**
 * Validates the entire definition, including dates outside the query, before projection.
 * Returns fresh normalized collections; throws VALIDATION_FAILED with bounded reason/value details.
 * Defaults to 62 elapsed days (padding excluded) and 100,000 in-window override dates
 * or supplied wall intervals (all rules plus overrides inside local-date padding).
 * The returned maxIntervals also bounds projection attempts in the expansion engine.
 */
export function validateExpansionInput(
  input: ExpansionInput,
  options?: ExpansionOptions,
): PreparedScheduleExpansion {
  // The order of these checks decides which error a doubly-invalid input reports.
  const limits = parseLimits(options);
  const schedule = readSchedule(input);

  const timeZone = parseTimeZone(schedule.timeZone);
  const range = parseQueryRange(input.range, limits.maxRangeDays);
  assertSuppliedSizeWithinBudget(
    schedule.rules,
    schedule.overrides,
    limits.maxIntervals,
    range,
    timeZone,
  );

  const rules = Array.from(schedule.rules, parseRule);
  const overrides = parseOverrides(schedule.overrides);

  return { timeZone, range, rules, overrides, limits };
}
