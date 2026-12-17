import type { ScheduleExpansionDefinition } from "../availability/expand-schedule.ts";
import { validateExpansionInput } from "../availability/validate-expansion.ts";
import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import { fromEpochMs, toEpochMs } from "../time/instant.ts";
import { timeValidationError } from "../time/validation.ts";
import type { IntervalMs } from "../types/time.ts";
import { assertDurationWithinCap } from "./duration.ts";
import type { GenerateSlotsInput, GenerateSlotsOptions, SlotBookingRules } from "./contracts.ts";
import { DEFAULT_MAX_EXPANSION_INTERVALS } from "../availability/validate-expansion.ts";

/** Independently owned validated state for internal slot predicates; no public root export. */
export interface PreparedSlotInput {
  schedule: ScheduleExpansionDefinition;
  bookingType: Required<SlotBookingRules>;
  resourceIds: [string];
  range: IntervalMs;
  nowMs: number;
  durationMs: number;
  slotIntervalMs: number;
  bufferBeforeMs: number;
  bufferAfterMs: number;
  minNoticeMs: number;
  blocked: IntervalMs[];
  externalBusy: IntervalMs[];
  limits: Required<GenerateSlotsOptions>;
}

const invalid = createInvalidInputError("Invalid slot input");

function positiveLimit(value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw invalid("invalid_slot_limit", value);
  }
  return value;
}

function ruleNumber(value: unknown, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw invalid("invalid_booking_rule", value);
  }
  return value;
}

function milliseconds(minutes: number): number {
  const result = minutes * 60_000;
  if (!Number.isSafeInteger(result)) {
    throw timeValidationError("out_of_range", minutes, "Minute arithmetic exceeds safe bounds");
  }
  return result;
}

function busyRange(value: unknown): IntervalMs {
  if (!isRecord(value)) throw invalid("invalid_busy_range", value);
  const { startMs, endMs } = value;
  if (
    typeof startMs !== "number" ||
    typeof endMs !== "number" ||
    !Number.isInteger(startMs) ||
    !Number.isInteger(endMs)
  ) {
    throw invalid("invalid_busy_range", value);
  }

  fromEpochMs(startMs);
  fromEpochMs(endMs);

  if (startMs >= endMs) {
    throw timeValidationError(
      startMs === endMs ? "empty_interval" : "invalid_interval",
      `${startMs}/${endMs}`,
      "Busy range start must precede its end",
    );
  }
  return { startMs, endMs };
}

function resolveLimits(options: GenerateSlotsOptions | undefined): Required<GenerateSlotsOptions> {
  if (options !== undefined && !isRecord(options)) {
    throw invalid("invalid_slot_limit", options);
  }

  return {
    maxRangeDays: positiveLimit(options?.maxRangeDays, 62),
    maxIntervals: positiveLimit(options?.maxIntervals, DEFAULT_MAX_EXPANSION_INTERVALS),
    maxCandidates: positiveLimit(options?.maxCandidates, 100_000),
    maxBusyRanges: positiveLimit(options?.maxBusyRanges, 100_000),
  };
}

/** Checks both snapshot containers and their combined size before any entry is read. */
function checkBusySnapshots(
  input: GenerateSlotsInput,
  maxBusyRanges: number,
): { blocked: readonly unknown[]; externalBusy: readonly unknown[] } {
  if (!Array.isArray(input.blocked)) throw invalid("invalid_busy_range", input.blocked);

  const externalBusy = input.externalBusy === undefined ? [] : input.externalBusy;
  if (!Array.isArray(externalBusy)) throw invalid("invalid_busy_range", externalBusy);

  const busyCount = input.blocked.length + externalBusy.length;
  if (busyCount > maxBusyRanges) throw invalid("busy_ranges_too_large", busyCount);

  return { blocked: input.blocked, externalBusy };
}

function singleResourceId(ids: unknown): [string] {
  if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string" || ids[0] === "") {
    throw invalid("invalid_resource_ids", ids);
  }
  return [ids[0]];
}

/** Validates every rule field, then converts the minute rules to elapsed milliseconds. */
function validateBookingRules(rules: unknown): {
  bookingType: Required<SlotBookingRules>;
  durationMs: number;
  slotIntervalMs: number;
  bufferBeforeMs: number;
  bufferAfterMs: number;
  minNoticeMs: number;
} {
  if (!isRecord(rules)) throw invalid("invalid_booking_rule", rules);

  const durationMinutes = ruleNumber(rules.durationMinutes, 1);
  assertDurationWithinCap(durationMinutes);

  const slotIntervalMinutes = ruleNumber(
    rules.slotIntervalMinutes === undefined ? durationMinutes : rules.slotIntervalMinutes,
    1,
  );
  const bufferBeforeMinutes = ruleNumber(rules.bufferBeforeMinutes, 0);
  const bufferAfterMinutes = ruleNumber(rules.bufferAfterMinutes, 0);
  const minNoticeMinutes = ruleNumber(rules.minNoticeMinutes, 0);

  const window = rules.bookingWindow;
  if (!isRecord(window) || window.kind !== "rolling") {
    throw invalid("invalid_booking_rule", window);
  }
  const days = ruleNumber(window.days, 0);

  const durationMs = milliseconds(durationMinutes);
  const slotIntervalMs = milliseconds(slotIntervalMinutes);
  const bufferBeforeMs = milliseconds(bufferBeforeMinutes);
  const bufferAfterMs = milliseconds(bufferAfterMinutes);
  const minNoticeMs = milliseconds(minNoticeMinutes);

  // Calendar-day projection itself belongs to the rolling-window predicate.
  if (!Number.isSafeInteger((days + 1) * 86_400_000)) {
    throw timeValidationError("out_of_range", days, "Rolling window exceeds safe day arithmetic");
  }

  return {
    bookingType: {
      durationMinutes,
      slotIntervalMinutes,
      bufferBeforeMinutes,
      bufferAfterMinutes,
      minNoticeMinutes,
      bookingWindow: { kind: "rolling", days },
    },
    durationMs,
    slotIntervalMs,
    bufferBeforeMs,
    bufferAfterMs,
    minNoticeMs,
  };
}

/**
 * Validates the entire configuration and every busy entry, including outside the query.
 * Reuses expansion/parser reasons and returns fresh collections without sorting or merging
 * stored bounds. Checks combined busy lengths before traversal and inherits schedule caps.
 * Rule minute arithmetic and derived query/buffer/notice instants must be supported.
 * Candidate-attempt and projection budgets are consumed by their respective enumerators.
 * Throws VALIDATION_FAILED with bounded reason/value details; reads no ambient clock.
 */
export function validateSlotInput(
  input: GenerateSlotsInput,
  options?: GenerateSlotsOptions,
): PreparedSlotInput {
  const limits = resolveLimits(options);

  if (!isRecord(input)) throw invalid("invalid_slot_input", input);

  const snapshots = checkBusySnapshots(input, limits.maxBusyRanges);
  const resourceIds = singleResourceId(input.resourceIds);
  const rules = validateBookingRules(input.bookingType);
  const expanded = validateExpansionInput(input, limits);
  const nowMs = toEpochMs(input.now);

  // Every instant later derived from the rules must stay within supported UTC years,
  // so predicates never fail midway through candidate evaluation.
  fromEpochMs(nowMs + rules.minNoticeMs);
  fromEpochMs(expanded.range.startMs - rules.bufferBeforeMs);
  fromEpochMs(expanded.range.endMs + rules.durationMs);
  fromEpochMs(expanded.range.endMs - 1 + rules.durationMs + rules.bufferAfterMs);

  return {
    schedule: { timeZone: expanded.timeZone, rules: expanded.rules, overrides: expanded.overrides },
    bookingType: rules.bookingType,
    resourceIds,
    range: expanded.range,
    nowMs,
    durationMs: rules.durationMs,
    slotIntervalMs: rules.slotIntervalMs,
    bufferBeforeMs: rules.bufferBeforeMs,
    bufferAfterMs: rules.bufferAfterMs,
    minNoticeMs: rules.minNoticeMs,
    blocked: Array.from(snapshots.blocked, busyRange),
    externalBusy: Array.from(snapshots.externalBusy, busyRange),
    limits,
  };
}
