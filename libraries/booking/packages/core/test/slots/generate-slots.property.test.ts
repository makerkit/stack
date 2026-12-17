import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "../../src/internal/temporal.ts";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { fromEpochMs, toEpochMs } from "../../src/time/instant.ts";
import type { IntervalMs } from "../../src/types/time.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { zone } from "../arbitraries/zones.ts";

const scenario = fc.record({
  timeZone: zone,
  duration: fc.integer({ min: 1, max: 180 }),
  step: fc.integer({ min: 7, max: 120 }),
  before: fc.integer({ min: 0, max: 60 }),
  after: fc.integer({ min: 0, max: 60 }),
  notice: fc.integer({ min: 0, max: 720 }),
  busy: fc.array(fc.tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 1, max: 120 })), {
    maxLength: 8,
  }),
  external: fc.array(
    fc.tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 1, max: 120 })),
    { maxLength: 8 },
  ),
});

function overlaps(candidate: IntervalMs, ranges: readonly IntervalMs[]): boolean {
  return ranges.some(
    (r) => Math.max(r.startMs, candidate.startMs) < Math.min(r.endMs, candidate.endMs),
  );
}

// Independent oracle visits every minute of known merged coverage and checks
// original anchors and snapshots directly, without engine predicates/algebra.
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function fixture(sample: Scenario) {
  const midnight = Temporal.PlainDate.from("2026-06-01").toZonedDateTime(
    sample.timeZone,
  ).epochMilliseconds;
  const at = (minutes: number) => midnight + minutes * 60_000;
  const ranges = (entries: [number, number][]) =>
    entries.map(([start, length]) => ({ startMs: at(start), endMs: at(start + length) }));
  const input: GenerateSlotsInput = {
    schedule: {
      timeZone: sample.timeZone,
      rules: [],
      overrides: [
        {
          date: "2026-06-01",
          intervals: [
            { start: "09:00", end: "17:00" },
            { start: "09:17", end: "16:00" },
            { start: "09:00", end: "17:00" },
          ],
        },
      ],
    },
    bookingType: {
      durationMinutes: sample.duration,
      slotIntervalMinutes: sample.step,
      bufferBeforeMinutes: sample.before,
      bufferAfterMinutes: sample.after,
      minNoticeMinutes: sample.notice,
      bookingWindow: { kind: "rolling", days: 0 },
    },
    resourceIds: ["resource"],
    now: fromEpochMs(midnight),
    range: { from: fromEpochMs(midnight), to: fromEpochMs(at(1440)) },
    blocked: ranges(sample.busy),
    externalBusy: ranges(sample.external),
  };
  const expected = [];
  for (let m = 540; m < 1020; m += 1) {
    const onGrid =
      (m - 540) % sample.step === 0 || (m >= 557 && m < 960 && (m - 557) % sample.step === 0);
    const candidate = {
      startMs: at(m - sample.before),
      endMs: at(m + sample.duration + sample.after),
    };
    if (
      onGrid &&
      m >= sample.notice &&
      m + sample.duration <= 1020 &&
      !overlaps(candidate, input.blocked) &&
      !overlaps(candidate, input.externalBusy!)
    ) {
      expected.push({
        startsAt: fromEpochMs(at(m)),
        endsAt: fromEpochMs(at(m + sample.duration)),
        resourceIds: ["resource"],
      });
    }
  }
  return { input, expected, at };
}
const starts = (input: GenerateSlotsInput) => generateSlots(input).slots.map((s) => s.startsAt);

describe("US007 full-generation properties", () => {
  it("P12/P13/P15: matches a brute-force oracle under query clipping and reordered inputs", () => {
    assertProperty(
      fc.property(scenario, (sample) => {
        const { input, expected, at } = fixture(sample);
        expect(generateSlots(input).slots).toEqual(expected);
        const reversed: GenerateSlotsInput = {
          ...input,
          schedule: {
            ...input.schedule,
            overrides: input.schedule.overrides.map((o) => ({
              ...o,
              intervals: [...o.intervals].reverse(),
            })),
          },
          blocked: [...input.blocked].reverse().concat(input.blocked),
          externalBusy: [...input.externalBusy!].reverse().concat(input.externalBusy!),
        };
        expect(generateSlots(reversed).slots).toEqual(expected);
        expect(
          generateSlots({
            ...input,
            range: { from: fromEpochMs(at(617) + 1), to: fromEpochMs(at(907)) },
          }).slots,
        ).toEqual(
          expected.filter(
            (s) => toEpochMs(s.startsAt) >= at(617) + 1 && toEpochMs(s.startsAt) < at(907),
          ),
        );
      }),
    );
  }, 120_000);

  it("P13/P14/P16: increasing notice/buffers, narrowing windows or adding conflicts only removes slots", () => {
    assertProperty(
      fc.property(scenario, (sample) => {
        const { input, at } = fixture(sample);
        const original = starts(input);
        const stricter = starts({
          ...input,
          bookingType: {
            ...input.bookingType,
            minNoticeMinutes: sample.notice + 60,
            bufferBeforeMinutes: sample.before + 15,
            bufferAfterMinutes: sample.after + 15,
          },
        });
        expect(stricter.every((s) => original.includes(s))).toBe(true);
        const extra = { startMs: at(600), endMs: at(660) };
        for (const key of ["blocked", "externalBusy"] as const) {
          expect(
            starts({ ...input, [key]: [...input[key]!, extra] }).every((s) => original.includes(s)),
          ).toBe(true);
          const removed = starts({ ...input, [key]: [] });
          expect(original.every((s) => removed.includes(s))).toBe(true);
        }
        const twoDays: GenerateSlotsInput = {
          ...input,
          range: { from: input.range.from, to: fromEpochMs(at(2880)) },
          schedule: {
            ...input.schedule,
            overrides: [
              ...input.schedule.overrides,
              { date: "2026-06-02", intervals: [{ start: "09:00", end: "17:00" }] },
            ],
          },
        };
        const wider = starts({
          ...twoDays,
          bookingType: { ...input.bookingType, bookingWindow: { kind: "rolling", days: 1 } },
        });
        expect(starts(twoDays)).toEqual(original);
        expect(original.every((s) => wider.includes(s))).toBe(true);
        expect(starts({ ...input, now: fromEpochMs(at(1440)) })).toEqual([]);
      }),
    );
  }, 120_000);
});
