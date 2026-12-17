import { parsePlainDate, parseTimeZone } from "@makerkit/booking/adapter";
import type { DateOverride, Schedule, WallTimeInterval, WeeklyRule } from "@makerkit/booking";
import {
  decodeInteger,
  decodeNullableString,
  decodeRecord,
  decodeString,
  decodeTimestamp,
  rowDecodeFailed,
} from "./scalars.ts";

function boundedInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    return rowDecodeFailed(field);
  }
  return value;
}

/** Formats minutes since midnight as "HH:MM"; 1440 becomes the end-only "24:00". */
function formatWallTime(minutes: number): string {
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  const rest = String(minutes % 60).padStart(2, "0");
  return `${hours}:${rest}`;
}

function interval(row: Record<string, unknown>): WallTimeInterval {
  const start = boundedInteger(row.start_minute, "start_minute", 0, 1439);
  const end = boundedInteger(row.end_minute, "end_minute", 1, 1440);
  if (end <= start) return rowDecodeFailed("end_minute");

  return { start: formatWallTime(start), end: formatWallTime(end) };
}

function compareIntervals(a: WallTimeInterval, b: WallTimeInterval): number {
  return a.start.localeCompare(b.start) || a.end.localeCompare(b.end);
}

function decodeRules(ruleRows: readonly unknown[]): WeeklyRule[] {
  return ruleRows
    .map((value) => {
      const rule = decodeRecord(value, "rule");
      const weekday = boundedInteger(rule.weekday, "weekday", 1, 7) as WeeklyRule["weekday"];
      return { weekday, ...interval(rule) };
    })
    .sort((a, b) => a.weekday - b.weekday || compareIntervals(a, b));
}

/** Groups override rows by date; a closed date cannot be combined with any other row. */
function decodeOverrides(overrideRows: readonly unknown[]): DateOverride[] {
  const dates = new Map<string, { closed: boolean; intervals: WallTimeInterval[] }>();
  for (const value of overrideRows) {
    const override = decodeRecord(value, "override");
    let date: string;
    try {
      date = parsePlainDate(decodeString(override.date, "date"));
    } catch {
      return rowDecodeFailed("date");
    }

    if (override.mode !== "replace") return rowDecodeFailed("mode");

    const closed = override.start_minute === null && override.end_minute === null;
    const existing = dates.get(date);
    if (existing && (existing.closed || closed)) return rowDecodeFailed("overrides");
    const group = existing ?? { closed, intervals: [] };
    if (!closed) group.intervals.push(interval(override));
    dates.set(date, group);
  }

  return [...dates]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, group]) => ({ date, intervals: group.intervals.sort(compareIntervals) }));
}

function decodeTimeZone(value: unknown): string {
  try {
    return parseTimeZone(decodeString(value, "time_zone"));
  } catch {
    return rowDecodeFailed("time_zone");
  }
}

/** Validates a projected schedule and its tenant-selected children, with deterministic aggregate order. */
export function decodeSchedule(
  value: unknown,
  ruleRows: readonly unknown[],
  overrideRows: readonly unknown[],
): Schedule {
  const row = decodeRecord(value, "schedule");
  const version = decodeInteger(row.version, "version", 1);

  // Fixed decode order, so the first invalid field deterministically names the failure.
  const rules = decodeRules(ruleRows);
  const overrides = decodeOverrides(overrideRows);
  const timeZone = decodeTimeZone(row.time_zone);

  return {
    version,
    id: decodeString(row.id, "id"),
    tenantId: decodeString(row.tenant_id, "tenant_id"),
    resourceId: decodeNullableString(row.resource_id, "resource_id"),
    name: decodeString(row.name, "name"),
    timeZone,
    rules,
    overrides,
    createdAt: decodeTimestamp(row.created_at, "created_at"),
    updatedAt: decodeTimestamp(row.updated_at, "updated_at"),
  };
}
