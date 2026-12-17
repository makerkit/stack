import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { groupSlotsByDay } from "../../src/presentation/group-slots-by-day.ts";
import type { Slot } from "../../src/types/entities.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { scheduleZones } from "../arbitraries/zones.ts";

const baseMs = Date.parse("2026-01-01T00:00:00Z");
const slots = fc.array(
  fc.record({
    start: fc.integer({ min: 0, max: 366 * 86_400_000 }),
    duration: fc.integer({ min: 1, max: 3 * 86_400_000 }),
    ids: fc.array(fc.constantFrom("host", "room", "desk"), { minLength: 1, maxLength: 4 }),
  }),
  { maxLength: 15 },
);

function identity(slot: Slot): string {
  return JSON.stringify(slot);
}

describe("P17: normalized slot identity and multiplicity in every shared viewer zone", () => {
  it.each(scheduleZones)(
    "preserves the multiset, dates, and stable order in %s",
    (timeZone) => {
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      assertProperty(
        fc.property(slots, (entries) => {
          const normalized: Slot[] = entries.map(({ start, duration, ids }) => ({
            startsAt: new Date(baseMs + start).toISOString(),
            endsAt: new Date(baseMs + start + duration).toISOString(),
            resourceIds: [...ids],
          }));
          // Explicit repeated occurrences ensure multiplicity is exercised on every nonempty run.
          const expected = normalized.flatMap((entry) => [entry, entry]);
          const input = expected.map((entry) =>
            Object.freeze({
              ...entry,
              startsAt: entry.startsAt.replace("Z", "+00:00"),
              resourceIds: Object.freeze([...entry.resourceIds]),
            }),
          );
          Object.freeze(input);
          const { days } = groupSlotsByDay({ slots: input as unknown as Slot[], timeZone });
          expect(
            days
              .flatMap((day) => day.slots)
              .map(identity)
              .sort(),
          ).toEqual(expected.map(identity).sort());
          expect(days.map((day) => day.date)).toEqual(days.map((day) => day.date).sort());
          for (const day of days) {
            for (const entry of day.slots) {
              const parts = formatter.formatToParts(new Date(entry.startsAt));
              const field = (type: string) => parts.find((part) => part.type === type)!.value;
              expect(day.date).toBe(`${field("year")}-${field("month")}-${field("day")}`);
            }
            const sorted = expected
              .filter((entry) => day.slots.some((actual) => identity(actual) === identity(entry)))
              .sort(
                (a, b) =>
                  Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
                  Date.parse(a.endsAt) - Date.parse(b.endsAt),
              );
            expect(day.slots).toEqual(sorted);
          }
        }),
      );
    },
    30_000,
  );
});
