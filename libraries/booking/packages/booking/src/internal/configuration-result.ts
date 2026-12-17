import type { BookingType, Resource, Schedule } from "@makerkit/booking-core";
import { compareText } from "./compare-text.ts";
import { invalidCommandResult } from "./command-result.ts";

/** A standalone write can be followed by another commit before its hydration read. */
export function configurationResult<T extends BookingType | Resource | Schedule>(
  stored: T | null,
  expectedVersion: number,
  snapshot: () => T,
): T {
  if (stored === null || stored.version < expectedVersion) throw invalidCommandResult();
  return stored.version === expectedVersion ? stored : snapshot();
}

export function scheduleSnapshot(schedule: Schedule): Schedule {
  const byTime = (a: { start: string; end: string }, b: { start: string; end: string }) =>
    compareText(a.start, b.start) || compareText(a.end, b.end);
  return {
    ...schedule,
    rules: schedule.rules.toSorted((a, b) => a.weekday - b.weekday || byTime(a, b)),
    overrides: schedule.overrides
      .map(({ date, intervals }) => ({ date, intervals: intervals.toSorted(byTime) }))
      .sort((a, b) => compareText(a.date, b.date)),
  };
}

export function bookingTypeSnapshot(type: BookingType): BookingType {
  const { assignmentStrategy, requiresConfirmation, ...rest } = type;
  return {
    ...rest,
    assignments: type.assignments.toSorted((a, b) => compareText(a.resourceId, b.resourceId)),
    ...(assignmentStrategy === "round-robin" ? { assignmentStrategy } : {}),
    ...(requiresConfirmation ? { requiresConfirmation: true } : {}),
  };
}
