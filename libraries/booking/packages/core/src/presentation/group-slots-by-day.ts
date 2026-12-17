import { createInvalidInputError, isRecord } from "../internal/guards.ts";
import { parseInstant } from "../time/instant.ts";
import { timeValidationError } from "../time/validation.ts";
import { parseTimeZone } from "../time/zone.ts";
import type { Slot } from "../types/entities.ts";
import type { InstantInput, PlainDateString, TimeZone } from "../types/time.ts";
import { toLocalParts } from "./to-local-parts.ts";

/** Slots to present in an explicit viewer zone, independent of the schedule zone. */
export interface GroupSlotsByDayInput {
  slots: readonly Slot[];
  timeZone: TimeZone;
}

/** Work limits checked before traversing slots. */
export interface GroupSlotsByDayOptions {
  /** Positive safe integer; defaults to 100,000 input occurrences, including duplicates. */
  maxSlots?: number;
}

/** Fresh day records containing normalized UTC slots, with duplicate occurrences retained. */
export interface GroupSlotsByDayResult {
  days: Array<{
    date: PlainDateString;
    slots: Slot[];
  }>;
}

const invalid = createInvalidInputError("Invalid slot grouping input");

function compare(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Orders by normalized start, then end; Array#sort is stable, so exact ties keep input order. */
function compareSlots(left: Slot, right: Slot): number {
  return compare(left.startsAt, right.startsAt) || compare(left.endsAt, right.endsAt);
}

function resolveMaxSlots(options: GroupSlotsByDayOptions | undefined): number {
  if (options !== undefined && !isRecord(options)) {
    throw invalid("invalid_grouping_limit", options);
  }

  const maxSlots = options?.maxSlots === undefined ? 100_000 : options.maxSlots;
  if (typeof maxSlots !== "number" || !Number.isSafeInteger(maxSlots) || maxSlots <= 0) {
    throw invalid("invalid_grouping_limit", maxSlots);
  }
  return maxSlots;
}

/** Validates one slot and returns a fresh copy with normalized UTC instants. */
function normalizeSlot(slot: unknown): Slot {
  if (!isRecord(slot)) throw invalid("invalid_slot", slot);
  if (!Array.isArray(slot.resourceIds) || slot.resourceIds.length === 0) {
    throw invalid("invalid_slot", slot.resourceIds);
  }

  const resourceIds: string[] = [];
  for (const id of slot.resourceIds) {
    if (typeof id !== "string" || id === "") throw invalid("invalid_slot", id);
    resourceIds.push(id);
  }

  // The parser validates unknown runtime values and preserves its precise error reasons.
  const startsAt = parseInstant(slot.startsAt as InstantInput);
  const endsAt = parseInstant(slot.endsAt as InstantInput);
  if (startsAt >= endsAt) {
    throw timeValidationError(
      startsAt === endsAt ? "empty_interval" : "invalid_interval",
      `${startsAt}/${endsAt}`,
      "Slot start must precede its end",
    );
  }

  return { startsAt, endsAt, resourceIds };
}

/**
 * Groups by viewer-local start date without splitting cross-midnight slots or merging
 * repeated-hour labels. Sorts days by date and slots by normalized start, then end;
 * exact ties retain input order. Copies every slot and resource array without mutation.
 * Accepts plural nonempty resource IDs. All endpoints use the existing instant parser.
 * Throws VALIDATION_FAILED with invalid_slot for malformed structures/resource arrays,
 * invalid_grouping_limit for invalid options, or slots_too_large before slot traversal.
 * Parser reasons propagate; empty/reversed slots use empty_interval/invalid_interval.
 */
export function groupSlotsByDay(
  input: GroupSlotsByDayInput,
  options?: GroupSlotsByDayOptions,
): GroupSlotsByDayResult {
  const maxSlots = resolveMaxSlots(options);

  if (!isRecord(input)) throw invalid("invalid_slot", input);
  if (!Array.isArray(input.slots)) throw invalid("invalid_slot", input.slots);
  if (input.slots.length > maxSlots) throw invalid("slots_too_large", input.slots.length);

  const timeZone = parseTimeZone(input.timeZone);

  const groups = new Map<PlainDateString, Slot[]>();
  for (const rawSlot of input.slots) {
    const slot = normalizeSlot(rawSlot);
    const { date } = toLocalParts({ instant: slot.startsAt, timeZone });

    let daySlots = groups.get(date);
    if (daySlots === undefined) {
      daySlots = [];
      groups.set(date, daySlots);
    }
    daySlots.push(slot);
  }

  const days = Array.from(groups, ([date, daySlots]) => ({
    date,
    slots: daySlots.sort(compareSlots),
  }));
  days.sort((left, right) => compare(left.date, right.date));

  return { days };
}
