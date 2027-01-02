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
  const { calendar } = input;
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
