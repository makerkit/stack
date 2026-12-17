import { BookingError } from "../errors.ts";
import { Temporal } from "../internal/temporal.ts";
import { merge } from "../intervals/merge.ts";
import type { MsRange } from "../intervals/merge.ts";
import { subtract } from "../intervals/subtract.ts";
import { fromEpochMs } from "../time/instant.ts";
import { describeInput, timeValidationError } from "../time/validation.ts";
import type { TimeZone, WallTimeInterval } from "../types/time.ts";
import type { WeeklyRule } from "../types/entities.ts";
import { projectWallInterval } from "./project-wall-interval.ts";
import { validateExpansionInput } from "./validate-expansion.ts";
import type { PreparedScheduleExpansion } from "./validate-expansion.ts";

/** A retained part of a split source still uses the original elapsed-time grid. */
export interface ScheduleSource extends MsRange {
  anchorMs?: number;
}

/** Internal nonempty sources and union coverage, both sorted and padded without query clipping. */
export interface ExpandedScheduleMs {
  sourceIntervals: ScheduleSource[];
  mergedIntervals: MsRange[];
}

function assertSupportedDate(date: Temporal.PlainDate): void {
  if (date.year < 1 || date.year > 9999) {
    throw timeValidationError(
      "out_of_range",
      date.toString(),
      "Padded expansion and projection must stay within local years 0001–9999",
    );
  }
}

function localDateAt(epochMs: number, timeZone: TimeZone): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(epochMs).toZonedDateTimeISO(timeZone).toPlainDate();
}

/**
 * Pads the query by one local date on each side, so wall intervals that start the
 * day before (overnight hours) or end the day after still contribute coverage.
 */
function paddedDateBounds(prepared: PreparedScheduleExpansion): {
  firstDate: Temporal.PlainDate;
  lastDate: Temporal.PlainDate;
} {
  const firstDate = localDateAt(prepared.range.startMs, prepared.timeZone).subtract({ days: 1 });
  const lastDate = localDateAt(prepared.range.endMs, prepared.timeZone).add({ days: 1 });

  assertSupportedDate(firstDate);
  assertSupportedDate(lastDate);

  return { firstDate, lastDate };
}

function groupRulesByWeekday(rules: WeeklyRule[]): Map<number, WeeklyRule[]> {
  const byWeekday = new Map<number, WeeklyRule[]>();

  for (const rule of rules) {
    const sameWeekday = byWeekday.get(rule.weekday);

    if (sameWeekday === undefined) {
      byWeekday.set(rule.weekday, [rule]);
    } else {
      sameWeekday.push(rule);
    }
  }

  return byWeekday;
}

/** Projects one wall interval, returning null when it collapses inside a DST gap. */
function projectSupported(
  date: Temporal.PlainDate,
  timeZone: TimeZone,
  interval: WallTimeInterval,
): MsRange | null {
  if (interval.end === "24:00") assertSupportedDate(date.add({ days: 1 }));

  const projected = projectWallInterval({ date: date.toString(), timeZone, interval });

  if (projected !== null) {
    // Reuse the instant formatter's supported UTC-year guard before retaining sources.
    fromEpochMs(projected.startMs);
    fromEpochMs(projected.endMs);
  }

  return projected;
}

interface ExpansionWork {
  dates: number;
  attempts: number;
}

interface ExpansionContext {
  prepared: PreparedScheduleExpansion;
  rules: Map<number, WeeklyRule[]>;
  overrides: Map<string, WallTimeInterval[]>;
  work: ExpansionWork;
  neededEndMs: number;
  forSlots: boolean;
}

function createContext(
  prepared: PreparedScheduleExpansion,
  slotLookaheadEndMs?: number,
): ExpansionContext {
  return {
    prepared,
    neededEndMs: slotLookaheadEndMs ?? prepared.range.endMs,
    forSlots: slotLookaheadEndMs !== undefined,
    rules: groupRulesByWeekday(prepared.rules),
    overrides: new Map(prepared.overrides.map(({ date, intervals }) => [date, intervals])),
    work: { dates: 0, attempts: 0 },
  };
}

function assertWorkBudget(
  context: ExpansionContext,
  first: Temporal.PlainDate,
  last: Temporal.PlainDate,
): void {
  const days = first.until(last).days + 1;
  let attempts = 0;

  for (const [weekday, rules] of context.rules) {
    const offset = (weekday - first.dayOfWeek + 7) % 7;
    const occurrences = Math.floor((days + 6 - offset) / 7);
    attempts += occurrences * rules.length;
  }

  const firstKey = first.toString();
  const lastKey = last.toString();

  const overrides =
    days === 1 ? ([[firstKey, context.overrides.get(firstKey)]] as const) : context.overrides;

  for (const [date, intervals] of overrides) {
    if (intervals === undefined) continue;
    if (date < firstKey || date > lastKey) continue;

    const weekday = Temporal.PlainDate.from(date).dayOfWeek;
    attempts += intervals.length - (context.rules.get(weekday)?.length ?? 0);
  }

  context.work.dates += days;
  context.work.attempts += attempts;

  const work = Math.max(context.work.dates, context.work.attempts);
  assertExpansionBudget(context, work);
}

function assertExpansionBudget(context: ExpansionContext, work: number): void {
  if (work > context.prepared.limits.maxIntervals) {
    throw new BookingError("VALIDATION_FAILED", "Schedule projection budget exceeded", {
      details: { reason: "expansion_too_large", value: describeInput(work) },
    });
  }
}

function assertLookaheadBudget(
  context: ExpansionContext,
  coverageEndMs: number,
  nextDate: Temporal.PlainDate,
): void {
  const elapsedDates = Math.ceil((context.neededEndMs - coverageEndMs) / (26 * 3_600_000));
  const endDate = localDateAt(context.neededEndMs, context.prepared.timeZone);
  // Historical date-line shifts can make a day longer than 26 hours, or shift
  // a gap endpoint into the following date. Keep the bound conservative there.
  const calendarDates = nextDate.until(endDate).days - 1;
  const minimumDates = Math.max(0, Math.min(elapsedDates, calendarDates));

  assertExpansionBudget(context, context.work.dates + minimumDates);
}

function isUnneededBoundaryPadding(
  context: ExpansionContext,
  date: Temporal.PlainDate,
  interval: WallTimeInterval,
): boolean {
  // Keep ordinary padded sources intact. At the upper supported boundary,
  // skip irrelevant starts before projecting an end that could cross year 9999.
  if (date.year < 9999 || date.add({ days: 1 }).year <= 9999) return false;

  const startMs = date
    .toPlainDateTime(interval.start)
    .toZonedDateTime(context.prepared.timeZone).epochMilliseconds;
  return startMs >= context.neededEndMs;
}

/** A rollback after midnight can temporarily revisit the preceding local date. */
function previousDateRollback(date: Temporal.PlainDate, timeZone: TimeZone): MsRange | undefined {
  const first = date.toZonedDateTime(timeZone);
  const later = date.toPlainDateTime().toZonedDateTime(timeZone, { disambiguation: "later" });
  if (later.epochMilliseconds <= first.epochMilliseconds) return undefined;

  const transition = first.getTimeZoneTransition("next");
  if (transition === null || transition.epochMilliseconds >= later.epochMilliseconds)
    return undefined;

  return { startMs: transition.epochMilliseconds, endMs: later.epochMilliseconds };
}

/**
 * Public expansion retains nominal sources. For slots, a neighboring date's
 * explicit override owns both coverage and grid on that date, even when
 * compatible projection shifts a gap forward or a rollback splits the day.
 */
function applyAdjacentOverrides(
  context: ExpansionContext,
  date: Temporal.PlainDate,
  sources: MsRange[],
): ScheduleSource[] {
  if (!context.forSlots || context.overrides.size === 0) return sources;

  const { timeZone } = context.prepared;
  const tomorrow = date.add({ days: 1 });
  if (context.overrides.has(tomorrow.toString())) {
    const cutoff = tomorrow.toZonedDateTime(timeZone).epochMilliseconds;
    sources = sources.filter((source) => source.startMs < cutoff);
    for (const source of sources) source.endMs = Math.min(source.endMs, cutoff);
  }

  if (!context.overrides.has(date.subtract({ days: 1 }).toString())) return sources;

  const rollback = previousDateRollback(date, timeZone);
  if (rollback === undefined) return sources;

  return sources.flatMap((source) =>
    subtract([source], [rollback]).map((part) => ({ ...part, anchorMs: source.startMs })),
  );
}

function projectDate(context: ExpansionContext, date: Temporal.PlainDate): ScheduleSource[] {
  const { prepared } = context;
  // An override, even an empty one, replaces that date's weekly hours entirely.
  const intervals =
    context.overrides.get(date.toString()) ?? context.rules.get(date.dayOfWeek) ?? [];
  if (intervals.length === 0) return [];

  const projections = new Map<string, MsRange | null>();
  const sources: MsRange[] = [];

  for (const interval of intervals) {
    const key = `${interval.start}/${interval.end}`;

    if (!projections.has(key)) {
      const beyondWindow = isUnneededBoundaryPadding(context, date, interval);
      projections.set(
        key,
        beyondWindow ? null : projectSupported(date, prepared.timeZone, interval),
      );
    }

    const projected = projections.get(key)!;
    if (projected !== null) sources.push({ ...projected });
  }

  return applyAdjacentOverrides(context, date, sources);
}

function expandDates(
  context: ExpansionContext,
  first: Temporal.PlainDate,
  last: Temporal.PlainDate,
): ScheduleSource[] {
  assertSupportedDate(first);
  assertSupportedDate(last);
  assertWorkBudget(context, first, last);

  const sources: ScheduleSource[] = [];
  for (
    let date = first;
    Temporal.PlainDate.compare(date, last) <= 0;
    date = date.add({ days: 1 })
  ) {
    for (const source of projectDate(context, date)) sources.push(source);
  }

  return sources;
}

function resultFromSources(sourceIntervals: ScheduleSource[]): ExpandedScheduleMs {
  sourceIntervals.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  return { sourceIntervals, mergedIntervals: merge(sourceIntervals) };
}

/**
 * Expands validated hours on padded local dates. Overrides replace weekly hours
 * before projection. Sources retain duplicates and anchors; coverage merges touching
 * intervals. Preflights exact projection attempts and visited dates independently
 * against maxIntervals, including empty dates and collapsed DST intervals.
 */
export function expandScheduleMs(
  input: Parameters<typeof validateExpansionInput>[0],
  options?: Parameters<typeof validateExpansionInput>[1],
): ExpandedScheduleMs {
  const prepared = validateExpansionInput(input, options);
  const { firstDate, lastDate } = paddedDateBounds(prepared);
  return resultFromSources(expandDates(createContext(prepared), firstDate, lastDate));
}

/**
 * Internal slot expansion: preflights the minimum remaining date work before
 * bounded date chunks extend contiguous query-end coverage (DEC011(3)).
 */
export function expandSlotScheduleMs(
  input: Parameters<typeof validateExpansionInput>[0],
  options: Parameters<typeof validateExpansionInput>[1],
  lookaheadEndMs: number,
): ExpandedScheduleMs {
  // Validate the supported instant even when an early coverage gap avoids lookahead.
  fromEpochMs(lookaheadEndMs);

  const prepared = validateExpansionInput(input, options);
  const context = createContext(prepared, lookaheadEndMs);
  const { firstDate, lastDate } = paddedDateBounds(prepared);
  const sources = expandDates(context, firstDate, lastDate);
  const initial = resultFromSources(sources);
  const coverage = initial.mergedIntervals.find(
    (interval) => interval.startMs < prepared.range.endMs && interval.endMs >= prepared.range.endMs,
  );
  if (coverage === undefined) return initial;

  let coverageEndMs = coverage.endMs;
  let nextDate = lastDate.add({ days: 1 });

  assertLookaheadBudget(context, coverageEndMs, nextDate);

  while (coverageEndMs < lookaheadEndMs) {
    const nextStartMs = nextDate.toZonedDateTime(prepared.timeZone).epochMilliseconds;
    if (coverageEndMs < nextStartMs) break;

    // A one-date chunk bounds work even when the configured duration spans years.
    const chunk = expandDates(context, nextDate, nextDate);
    const extended = merge([{ startMs: coverage.startMs, endMs: coverageEndMs }, ...chunk]);
    coverageEndMs = extended[0]!.endMs;
    for (const source of chunk) sources.push(source);
    nextDate = nextDate.add({ days: 1 });
  }

  return resultFromSources(sources);
}
