import { prepareSlotAvailability, isBookedRangeAvailable } from "../../src/slots/availability.ts";
import type { GenerateSlotsInput, GenerateSlotsOptions } from "../../src/slots/contracts.ts";
import { enumerateSlotStarts } from "../../src/slots/grid.ts";
import { validateSlotInput } from "../../src/slots/validate-input.ts";

/** Creates fresh single-resource state with fixed dates for candidate-mechanics tests. */
export function request(overrides: Partial<GenerateSlotsInput> = {}): GenerateSlotsInput {
  return {
    schedule: {
      timeZone: "UTC",
      rules: [],
      overrides: [{ date: "2026-06-01", intervals: [{ start: "09:00", end: "17:00" }] }],
    },
    bookingType: {
      durationMinutes: 60,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days: 62 },
    },
    resourceIds: ["resource"],
    blocked: [],
    now: "2026-06-01T00:00:00Z",
    range: { from: "2026-06-01T00:00:00Z", to: "2026-06-02T00:00:00Z" },
    ...overrides,
  };
}

/** Exercises candidate mechanics only; business predicates belong to the composition story. */
export function availableStarts(
  input: GenerateSlotsInput,
  options?: GenerateSlotsOptions,
): number[] {
  const prepared = validateSlotInput(input, options);
  const availability = prepareSlotAvailability(prepared);
  return enumerateSlotStarts({
    ...prepared,
    ...availability,
    maxCandidates: prepared.limits.maxCandidates,
  }).filter((startMs) =>
    isBookedRangeAvailable({
      bookedRange: { startMs, endMs: startMs + prepared.durationMs },
      mergedIntervals: availability.mergedIntervals,
    }),
  );
}
