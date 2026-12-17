import { parseTimeZone } from "@makerkit/booking/adapter";
import type { BookingType } from "@makerkit/booking";
import {
  decodeInteger,
  decodeJsonObject,
  decodeNullableString,
  decodeNullableTimestamp,
  decodeRecord,
  decodeString,
  decodeTimestamp,
  rowDecodeFailed,
} from "./scalars.ts";

/** Orders by UTF-16 code units so assignment order never depends on the runtime locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function decodeLimitTimeZone(value: unknown): string {
  try {
    return parseTimeZone(decodeString(value, "limit_time_zone"));
  } catch {
    return rowDecodeFailed("limit_time_zone");
  }
}

/** Decodes configuration; legacy null slot intervals use duration, while null booking windows fail (DEC004). */
export function decodeBookingType(value: unknown, assignmentRows: readonly unknown[]): BookingType {
  const row = decodeRecord(value, "booking_type");
  const durationMinutes = decodeInteger(row.duration_minutes, "duration_minutes", 1);
  const window = decodeJsonObject(row.booking_window, "booking_window");
  if (window.kind !== "rolling") return rowDecodeFailed("booking_window");
  const days = decodeInteger(window.days, "booking_window", 0);
  const assignments = assignmentRows
    .map((value) => {
      const assignment = decodeRecord(value, "assignment");
      return {
        resourceId: decodeString(assignment.resource_id, "resource_id"),
        scheduleId: decodeNullableString(assignment.schedule_id, "schedule_id"),
      };
    })
    .sort((a, b) => compareCodeUnits(a.resourceId, b.resourceId));
  const strategy = row.assignment_strategy;
  if (strategy != null && strategy !== "collective" && strategy !== "round-robin") {
    return rowDecodeFailed("assignment_strategy");
  }
  const limits: NonNullable<BookingType["bookingLimits"]> = {};
  for (const [column, key] of [
    ["per_day_limit", "perDay"],
    ["per_week_limit", "perWeek"],
  ] as const) {
    if (row[column] == null) continue;
    const count = decodeInteger(row[column], column, 1);
    if (count > 32767) return rowDecodeFailed(column);
    limits[key] = count;
  }
  // The column is absent from rows read through a database that predates it.
  if (row.limit_time_zone != null) limits.timeZone = decodeLimitTimeZone(row.limit_time_zone);

  return {
    ...(row.requires_confirmation === true ? { requiresConfirmation: true } : {}),
    ...(strategy === "round-robin" ? { assignmentStrategy: strategy } : {}),
    ...(Object.keys(limits).length === 0 ? {} : { bookingLimits: limits }),
    version: decodeInteger(row.version, "version", 1),
    id: decodeString(row.id, "id"),
    tenantId: decodeString(row.tenant_id, "tenant_id"),
    name: decodeString(row.name, "name"),
    slug: decodeNullableString(row.slug, "slug"),
    durationMinutes,
    slotIntervalMinutes:
      row.slot_interval_minutes === null
        ? durationMinutes
        : decodeInteger(row.slot_interval_minutes, "slot_interval_minutes", 1),
    bufferBeforeMinutes: decodeInteger(row.buffer_before_minutes, "buffer_before_minutes", 0),
    bufferAfterMinutes: decodeInteger(row.buffer_after_minutes, "buffer_after_minutes", 0),
    minNoticeMinutes: decodeInteger(row.min_notice_minutes, "min_notice_minutes", 0),
    bookingWindow: { kind: "rolling", days },
    assignments,
    metadata: decodeJsonObject(row.metadata, "metadata"),
    archivedAt: decodeNullableTimestamp(row.archived_at, "archived_at"),
    createdAt: decodeTimestamp(row.created_at, "created_at"),
    updatedAt: decodeTimestamp(row.updated_at, "updated_at"),
  };
}
