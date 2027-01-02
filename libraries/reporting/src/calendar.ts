import { checkObject, invalid, MAX_BUCKETS, tooMany } from "./errors.ts";

export type CalendarBucket = "day" | "week" | "month" | "quarter" | "year";

/** UTC date or a strict YYYY-MM-DD label. */
export type CalendarDate = Date | string;

export interface CalendarWindow {
  start: Date;
  /** Exclusive. */
  end: Date;
}

export interface CalendarRange {
  start: CalendarDate;
  /** Exclusive. Both endpoints must be UTC midnight. */
  end: CalendarDate;
}

interface BucketOptions {
  bucket: CalendarBucket;
  /** Sunday is 0, Monday (the default) is 1. */
  weekStart?: number;
}

export interface BucketInput extends BucketOptions {
  date: CalendarDate;
}

export interface BucketDaysInput extends CalendarRange, BucketOptions {
  /** A positive integer up to MAX_BUCKETS. Overlong ranges are refused in full. */
  limit: number;
}

export interface PreviousWindowInput extends CalendarRange {
  /** Omit for the same number of days immediately before this range. */
  calendar?: Exclude<CalendarBucket, "day">;
  /** Full previous calendar bucket, or the original elapsed-day comparison. */
  comparison?: "elapsed" | "full";
  weekStart?: number;
}

export interface RollupWindowInput {
  now: Date;
  /** UTC day of the last persisted rollup, or null for the first run. */
  lastDay: string | null;
  /** Number of retained UTC days, including today. */
  retentionDays: number;
  /** Recompute at least this many days before today, within retention. */
  lookbackDays: number;
}

const DAY = 86_400_000;
const MONTHS = { month: 1, quarter: 3, year: 12 };

function checked(date: Date, path: string): Date {
  const year = date.getUTCFullYear();
  if (!(year >= 1 && year <= 9999)) invalid(path, "out_of_range");
  return date;
}

function dateOf(value: CalendarDate, path: string): Date {
  if (typeof value === "string") {
    if (!/^\d{4}-\d\d-\d\d$/.test(value)) invalid(path, "expected_calendar_day");
    const date = checked(new Date(value + "T00:00:00Z"), path);
    if (!date.toISOString().startsWith(value)) invalid(path, "invalid_day");
    return date;
  }
  if (!(value instanceof Date)) invalid(path, "expected_date");
  return checked(new Date(value.getTime()), path);
}

function readRange(input: CalendarRange): CalendarWindow {
  const start = dateOf(input.start, "start");
  const end = dateOf(input.end, "end");
  if (start.getTime() % DAY || end.getTime() % DAY) invalid("range", "expected_utc_midnight");
  if (end <= start) invalid("range", "expected_increasing_range");
  return { start, end };
}

function readBucket(input: BucketOptions): BucketOptions & { weekStart: number } {
  const { bucket, weekStart = 1 } = input;
  if (
    bucket !== "day" &&
    bucket !== "week" &&
    !(typeof bucket === "string" && Object.hasOwn(MONTHS, bucket))
  ) {
    invalid("bucket", "unknown_bucket");
  }
  if (!Number.isInteger(weekStart) || weekStart < 0 || weekStart > 6)
    invalid("weekStart", "invalid_weekday");
  return { bucket, weekStart };
}

// Use UTC setters throughout. Date.UTC remaps years 1–99 into the 1900s.
function floor(date: Date, bucket: CalendarBucket, weekStart: number): Date {
  date.setUTCHours(0, 0, 0, 0);
  if (bucket === "week") {
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 7 - weekStart) % 7));
  } else if (bucket !== "day") {
    const month = date.getUTCMonth();
    date.setUTCMonth(month - (month % MONTHS[bucket]), 1);
  }
  return checked(date, "bucket");
}

function advance(date: Date, bucket: CalendarBucket): Date {
  if (bucket === "day" || bucket === "week") {
    date.setUTCDate(date.getUTCDate() + (bucket === "week" ? 7 : 1));
  } else {
    date.setUTCMonth(date.getUTCMonth() + MONTHS[bucket], 1);
  }
  return date;
}

/** First UTC midnight in the bucket containing the supplied date. */
export function bucketStart(input: BucketInput): Date {
  checkObject(input);
  const { bucket, weekStart } = readBucket(input);
  return floor(dateOf(input.date, "date"), bucket, weekStart);
}

/** First UTC midnight after the bucket containing the supplied date. */
export function nextBucket(input: BucketInput): Date {
  return checked(advance(bucketStart(input), input.bucket), "bucket");
}

/** Sorted labels for every bucket intersecting [start, end), including partial buckets. */
export function bucketDays(input: BucketDaysInput): string[] {
  checkObject(input);
  const { bucket, weekStart } = readBucket(input);
  const { start, end } = readRange(input);
  const { limit } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BUCKETS)
    invalid("limit", "out_of_range");
  const days: string[] = [];
  for (const at = floor(start, bucket, weekStart); at < end; advance(at, bucket)) {
    if (days.length === limit) tooMany();
    days.push(at.toISOString().slice(0, 10));
  }
  return days;
}

/** Match elapsed days from a previous calendar start, capped at the current start. */
export function previousWindow(input: PreviousWindowInput): CalendarWindow {
  checkObject(input);
  const { start, end } = readRange(input);
  const length = end.getTime() - start.getTime();
  const { calendar, comparison = "elapsed", weekStart = 1 } = input;
  if (comparison !== "elapsed" && comparison !== "full") invalid("comparison", "unknown");
  if (comparison === "full") {
    if (!calendar || !(["week", "month", "quarter", "year"] as string[]).includes(calendar))
      invalid("calendar", "required");
    const boundary = bucketStart({ date: start, bucket: calendar, weekStart });
    const earlier = new Date(boundary.getTime() - DAY);
    return { start: bucketStart({ date: earlier, bucket: calendar, weekStart }), end: boundary };
  }
  const before = new Date(start.getTime());
  if (calendar === undefined) {
    before.setTime(start.getTime() - length);
  } else if (calendar === "week") {
    before.setUTCDate(before.getUTCDate() - 7);
  } else {
    if (typeof calendar !== "string" || !Object.hasOwn(MONTHS, calendar))
      invalid("calendar", "unknown_calendar");
    before.setUTCMonth(before.getUTCMonth() - MONTHS[calendar] + 1, 0);
    before.setUTCDate(Math.min(start.getUTCDate(), before.getUTCDate()));
  }
  return {
    start: checked(before, "start"),
    end: new Date(Math.min(before.getTime() + length, start.getTime())),
  };
}

/** UTC days to recompute for late arrivals and missed runs, including today. */
export function rollupWindow(input: RollupWindowInput): CalendarWindow {
  checkObject(input);
  const { now, lastDay, retentionDays, lookbackDays } = input;
  if (!(now instanceof Date)) invalid("now", "expected_date");
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > MAX_BUCKETS) {
    invalid("retentionDays", "out_of_range");
  }
  if (!Number.isSafeInteger(lookbackDays) || lookbackDays < 0)
    invalid("lookbackDays", "out_of_range");
  if (lastDay !== null && typeof lastDay !== "string") invalid("lastDay", "expected_calendar_day");
  const today = bucketStart({ date: now, bucket: "day" }).getTime();
  const oldest = today - (retentionDays - 1) * DAY;
  const last = lastDay === null ? oldest : dateOf(lastDay, "lastDay").getTime();
  const resume = Math.min(last, today - Math.min(lookbackDays, retentionDays - 1) * DAY);
  return {
    start: checked(new Date(Math.max(oldest, resume)), "start"),
    end: checked(new Date(today + DAY), "end"),
  };
}

export interface BusinessDaysInput extends CalendarRange {
  weekdays?: readonly number[];
  holidays?: readonly string[];
  limit: number;
}

/** Business dates from civil labels. The caller chooses the reporting calendar. */
export function businessDays(input: BusinessDaysInput): string[] {
  checkObject(input);
  const { weekdays = [1, 2, 3, 4, 5], holidays = [], limit } = input;
  if (!Array.isArray(weekdays) || weekdays.length < 1 || weekdays.length > 7)
    invalid("weekdays", "range");
  if (!Array.isArray(holidays) || holidays.length > MAX_BUCKETS) invalid("holidays", "limit");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BUCKETS) invalid("limit", "range");
  for (const day of weekdays)
    if (!Number.isInteger(day) || day < 0 || day > 6) invalid("weekdays", "invalid");
  for (const date of holidays) {
    if (typeof date !== "string") invalid("holidays", "expected_day");
    dateOf(date, "holidays");
  }
  const excluded = new Set(holidays);
  const labels = bucketDays({ ...input, bucket: "day", limit: MAX_BUCKETS }).filter(
    (label) => weekdays.includes(new Date(label).getUTCDay()) && !excluded.has(label),
  );
  if (labels.length > limit) tooMany();
  return labels;
}

export interface HourWindow extends CalendarWindow {
  /** Stable instant key, including across repeated wall-clock hours. */
  at: string;
  local: string;
}

/** Consecutive elapsed hours starting at the supplied instant, with a clipped last hour. */
export function hourlyWindows(
  input: CalendarWindow & { zone: string; limit: number },
): HourWindow[] {
  checkObject(input);
  const { start, end, zone, limit } = input;
  if (!(start instanceof Date) || !(end instanceof Date) || end <= start)
    invalid("range", "invalid");
  checked(start, "start");
  checked(end, "end");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BUCKETS) invalid("limit", "range");
  if (typeof zone !== "string" || zone.length > 128) invalid("zone", "invalid");
  const hour = 3_600_000;
  const count = Math.ceil((end.getTime() - start.getTime()) / hour);
  if (count > limit) tooMany();
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZoneName: "longOffset",
    });
  } catch {
    return invalid("zone", "unknown");
  }
  return Array.from({ length: count }, (_, index) => {
    const at = new Date(start.getTime() + index * hour);
    return {
      at: at.toISOString(),
      local: formatter.format(at),
      start: at,
      end: new Date(Math.min(at.getTime() + hour, end.getTime())),
    };
  });
}
