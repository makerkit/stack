import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "../../src/internal/temporal.ts";
import { merge } from "../../src/intervals/merge.ts";
import { isBookedRangeAvailable } from "../../src/slots/availability.ts";
import { enumerateSlotStarts } from "../../src/slots/grid.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { instantNearTransition } from "../arbitraries/transitions.ts";
import { zone } from "../arbitraries/zones.ts";
import { availableStarts, request } from "./us002-helpers.ts";

const boundedCase = fc.record({
  sources: fc.array(
    fc.record({ start: fc.integer({ min: 0, max: 60 }), length: fc.integer({ min: 1, max: 60 }) }),
    { maxLength: 8 },
  ),
  step: fc.integer({ min: 1, max: 30 }),
  duration: fc.integer({ min: 1, max: 45 }),
  from: fc.integer({ min: 0, max: 60 }),
  length: fc.integer({ min: 1, max: 60 }),
});

type GridCase = typeof boundedCase extends fc.Arbitrary<infer T> ? T : never;

// Independent discrete oracle: inspect each possible minute rather than stepping
// grids, and require every booked minute to belong to some original source.
function oracle(input: GridCase): number[] {
  const result: number[] = [];
  for (let start = input.from; start < input.from + input.length; start += 1) {
    const onGrid = input.sources.some(
      (source) =>
        start >= source.start &&
        start < source.start + source.length &&
        (start - source.start) % input.step === 0,
    );
    const contained = Array.from({ length: input.duration }, (_, i) => start + i).every((minute) =>
      input.sources.some(
        (source) => source.start <= minute && minute < source.start + source.length,
      ),
    );
    if (onGrid && contained) result.push(start * 60_000);
  }
  return result;
}

function actual(input: GridCase): number[] {
  const sourceIntervals = input.sources.map(({ start, length }) => ({
    startMs: start * 60_000,
    endMs: (start + length) * 60_000,
  }));
  const mergedIntervals = merge(sourceIntervals);
  return enumerateSlotStarts({
    sourceIntervals,
    range: { startMs: input.from * 60_000, endMs: (input.from + input.length) * 60_000 },
    slotIntervalMs: input.step * 60_000,
    maxCandidates: 1000,
  }).filter((startMs) =>
    isBookedRangeAvailable({
      bookedRange: { startMs, endMs: startMs + input.duration * 60_000 },
      mergedIntervals,
    }),
  );
}

const zonedCase = zone.chain((timeZone) =>
  instantNearTransition(timeZone).chain((instant) =>
    fc.record({
      timeZone: fc.constant(timeZone),
      instant: fc.constant(instant),
      duration: fc.integer({ min: 1, max: 3 * 1440 }),
      step: fc.integer({ min: 7, max: 180 }),
      offset: fc.integer({ min: 0, max: 86_400_000 - 1 }),
    }),
  ),
);

describe("candidate and availability properties", () => {
  it("P12/I6: candidates and booked containment match an independent bounded oracle", () => {
    assertProperty(
      fc.property(boundedCase, (input) => {
        expect(actual(input)).toEqual(oracle(input));
        expect(actual({ ...input, sources: [...input.sources].reverse() })).toEqual(oracle(input));
      }),
    );
  });

  it("P15: restricting a query preserves exactly the same starts and containment", () => {
    assertProperty(
      fc.property(boundedCase, (input) => {
        const restricted = {
          ...input,
          from: input.from + Math.floor(input.length / 2),
          length: Math.ceil(input.length / 2),
        };
        expect(actual(restricted)).toEqual(
          oracle(input).filter((start) => start >= restricted.from * 60_000),
        );
      }),
    );
  });

  it("P15/N1–N4: narrow queries retain projected anchors and multi-day coverage in every shared zone", () => {
    assertProperty(
      fc.property(zonedCase, ({ timeZone, instant, duration, step, offset }) => {
        const date = Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone).toPlainDate();
        const from = toEpochMs(`${date.toString()}T00:00:00Z`);
        const input = request({
          schedule: {
            timeZone,
            rules: [],
            overrides: Array.from({ length: 8 }, (_, i) => ({
              date: date.add({ days: i - 1 }).toString(),
              intervals: [
                { start: "00:00", end: "24:00" },
                { start: "00:15", end: "24:00" },
              ],
            })),
          },
          range: { from: fromEpochMs(from), to: fromEpochMs(from + 86_400_000) },
        });
        input.bookingType.durationMinutes = duration;
        input.bookingType.slotIntervalMinutes = step;
        const wide = availableStarts(input);
        const narrowStart = from + offset;
        const narrow = {
          ...input,
          range: { from: fromEpochMs(narrowStart), to: fromEpochMs(narrowStart + 1) },
        };
        expect(availableStarts(narrow)).toEqual(wide.filter((start) => start === narrowStart));
        // Also check actual grid points to avoid a vacuous off-grid-only property.
        for (const start of wide.slice(0, 2)) {
          expect(
            availableStarts({
              ...input,
              range: { from: fromEpochMs(start), to: fromEpochMs(start + 1) },
            }),
          ).toEqual([start]);
        }
      }),
    );
  }, 120_000);
});
