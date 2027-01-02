import { invalid } from "./errors.ts";

const dayMs = 86_400_000;
export const periods = [
  "today",
  "yesterday",
  "tomorrow",
  "last7Days",
  "last30Days",
  "next7Days",
  "next30Days",
  "thisWeek",
  "lastWeek",
  "thisMonth",
  "lastMonth",
  "thisQuarter",
  "lastQuarter",
  "nextQuarter",
  "thisYear",
  "lastYear",
  "yearToDate",
  "monthToDate",
] as const;

type Period = (typeof periods)[number];

const firstInstant = Date.parse("0001-01-01");
const endInstant = Date.parse("+010000-01-01");

function inRange(ms: number) {
  return ms >= firstInstant && ms < endInstant;
}

export function utcInstant(ms: number) {
  if (!inRange(ms)) invalid("date", "out_of_range");
  return new Date(ms).toISOString();
}

function isoDay(date: Date) {
  return utcInstant(date.getTime()).slice(0, 10);
}

export function validDay(value: string) {
  return (
    /^\d{4}-\d\d-\d\d$/u.test(value) &&
    value >= "0001-01-01" &&
    Number.isFinite(Date.parse(value)) &&
    isoDay(new Date(value)) === value
  );
}

export function validInstant(value: string) {
  return (
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(
      value,
    ) &&
    validDay(value.slice(0, 10)) &&
    inRange(Date.parse(value))
  );
}

function offsets(zone: string) {
  if (typeof zone !== "string" || !zone || zone.length > 128) invalid("zone", "invalid");
  if (zone === "UTC") return () => 0;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      timeZoneName: "longOffset",
    });
  } catch {
    return invalid("zone", "unknown");
  }
  return (ms: number) => {
    const offset = formatter.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value;
    if (offset === "GMT") return 0;
    // Some historical offsets include seconds, for example GMT-04:56:02.
    const match = /^GMT([+-])(\d\d):(\d\d)(?::(\d\d))?$/u.exec(offset ?? "");
    if (!match) invalid("zone", "offset");
    const [, sign, hours, minutes, seconds = "0"] = match;
    const total = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
    return total * (sign === "+" ? 1000 : -1000);
  };
}

export function shiftDay(day: string, delta: number) {
  return isoDay(new Date(Date.parse(day) + delta * dayMs));
}

/** UTC instants where "local date >= day" changes truth value. */
export function dayBoundary(day: string, zone: string): [number] | [number, number, number] {
  const utc = Date.parse(day);
  const offset = offsets(zone);
  const prior = offset(utc - dayMs);
  const a = utc - prior;
  const b = utc - offset(utc + dayMs);
  if (a === b) return [a];

  // An offset change can skip midnight, or return to yesterday after midnight.
  // Search for the change in offset. The local calendar date can run backwards.
  let lo = Math.min(a, b);
  let hi = Math.max(a, b);
  if (offset(lo) !== prior) return [b];
  if (offset(hi - 1) === prior) return [a];
  while (lo + 1 < hi) {
    const point = Math.floor((lo + hi) / 2);
    if (offset(point) === prior) lo = point;
    else hi = point;
  }
  return a < b ? [a, hi, b] : [hi];
}

/** A named host calendar resolves inclusive local dates using the supplied day. */
export type CalendarPeriod = (today: string) => readonly [string, string];
export interface PeriodSpec {
  unit: "days" | "weeks" | "months" | "businessDays";
  length: number;
  /** Distance from the end of the current period. Negative means earlier. */
  offset?: number;
  weekStart?: number;
  workdays?: readonly number[];
  holidays?: readonly string[];
}
export function calendarPeriod(spec: PeriodSpec): CalendarPeriod {
  if (
    !spec ||
    !["days", "weeks", "months", "businessDays"].includes(spec.unit) ||
    (spec.workdays !== undefined && (!Array.isArray(spec.workdays) || spec.workdays.length > 7)) ||
    (spec.holidays !== undefined && (!Array.isArray(spec.holidays) || spec.holidays.length > 3660))
  )
    invalid("period", "shape");
  const { unit, length, offset = 0, weekStart = 1 } = spec;
  const weekdays = new Set(spec.workdays ?? [1, 2, 3, 4, 5]);
  const holidays = new Set(spec.holidays ?? []);
  const weekday = (n: number) => Number.isInteger(n) && n >= 0 && n < 7;
  if (
    !Number.isInteger(length) ||
    length < 1 ||
    length > 3660 ||
    !Number.isInteger(offset) ||
    Math.abs(offset) > 3660 ||
    !weekday(weekStart) ||
    !weekdays.size ||
    ![...weekdays].every(weekday) ||
    holidays.size > 3660 ||
    ![...holidays].every((value) => typeof value === "string" && validDay(value))
  )
    invalid("period", "range");
  return (today) => {
    if (!validDay(today)) invalid("date", "day");
    if (unit === "days") return [shiftDay(today, offset - length + 1), shiftDay(today, offset)];
    const date = new Date(today);
    if (unit === "weeks") {
      const end = 6 - ((date.getUTCDay() + 7 - weekStart) % 7) + 7 * offset;
      return [shiftDay(today, end + 1 - 7 * length), shiftDay(today, end)];
    }
    if (unit === "months") {
      date.setUTCMonth(date.getUTCMonth() + offset + 1, 1);
      const end = shiftDay(isoDay(date), -1);
      date.setUTCMonth(date.getUTCMonth() - length, 1);
      return [isoDay(date), end];
    }
    if (unit !== "businessDays") invalid("period", "unit");
    const move = (start: string, count: number) => {
      let day = start;
      const step = count > 0 ? 1 : -1;
      for (let remaining = Math.abs(count); ; day = shiftDay(day, step)) {
        if (weekdays.has(new Date(day).getUTCDay()) && !holidays.has(day) && remaining-- === 0)
          return day;
      }
    };
    const end = move(move(today, 0), offset);
    return [move(end, 1 - length), end];
  };
}

export function relativeDays(
  token: string,
  now: Date,
  zone: string,
  weekStart = 1,
  custom?: Readonly<Record<string, CalendarPeriod>>,
): [string, string] {
  const ms = now.getTime();
  const today = isoDay(new Date(ms + offsets(zone)(ms)));
  if (custom && Object.hasOwn(custom, token)) {
    try {
      const result = custom[token]!(today);
      if (
        Array.isArray(result) &&
        result.length === 2 &&
        result.every((day) => typeof day === "string" && validDay(day)) &&
        result[0] <= result[1]
      )
        return [result[0], result[1]];
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      /* invalid host calendars must never broaden the filter */
    }
    return invalid("period", "invalid");
  }
  const date = new Date(today);
  const week = -((date.getUTCDay() + 7 - weekStart) % 7);
  const month = date.getUTCMonth();
  const quarter = month - (month % 3);
  const days = (a: number, b = a): [string, string] => [shiftDay(today, a), shiftDay(today, b)];
  function months(start: number, length?: number): [string, string] {
    const first = new Date(today);
    first.setUTCMonth(start, 1);
    const last = new Date(today);
    if (length !== undefined) last.setUTCMonth(start + length, 0);
    return [isoDay(first), isoDay(last)];
  }
  switch (token as Period) {
    case "today":
      return days(0);
    case "tomorrow":
      return days(1);
    case "yesterday":
      return days(-1);
    case "last7Days":
      return days(-6, 0);
    case "last30Days":
      return days(-29, 0);
    case "next7Days":
      return days(0, 6);
    case "next30Days":
      return days(0, 29);
    case "thisWeek":
      return days(week, week + 6);
    case "lastWeek":
      return days(week - 7, week - 1);
    case "thisMonth":
      return months(month, 1);
    case "lastMonth":
      return months(month - 1, 1);
    case "thisYear":
      return months(0, 12);
    case "lastYear":
      return months(-12, 12);
    case "thisQuarter":
      return months(quarter, 3);
    case "lastQuarter":
      return months(quarter - 3, 3);
    case "nextQuarter":
      return months(quarter + 3, 3);
    case "monthToDate":
      return months(month);
    case "yearToDate":
      return months(0);
  }
}

/** First later instant with a different local date, even if the clock returns to yesterday. */
export function nextCalendarChange(at: Date, zone: string): Date {
  if (!(at instanceof Date) || !inRange(at.getTime())) invalid("at", "invalid");
  const ms = at.getTime();
  const today = utcInstant(ms + offsets(zone)(ms)).slice(0, 10);
  // The date changes either down through today's lower boundary or up through tomorrow's.
  const crossings = [...dayBoundary(today, zone), ...dayBoundary(shiftDay(today, 1), zone)];
  const next = Math.min(...crossings.filter((tick) => tick > ms));
  if (!inRange(next)) invalid("date", "out_of_range");
  return new Date(next);
}
