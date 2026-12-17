import { readdirSync, readFileSync } from "node:fs";
import { BookingError } from "../../src/errors.ts";
import { groupSlotsByDay } from "../../src/presentation/group-slots-by-day.ts";
import type { GroupSlotsByDayInput } from "../../src/presentation/group-slots-by-day.ts";
import type { GenerateSlotsInput } from "../../src/slots/contracts.ts";
import { generateSlots } from "../../src/slots/generate-slots.ts";
import { validateBookingRequest } from "../../src/slots/validate-booking-request.ts";
import type { ValidateBookingRequestInput } from "../../src/slots/validate-booking-request.ts";

type FixtureOperation =
  | { operation: "generate"; input: GenerateSlotsInput }
  | { operation: "validate"; input: ValidateBookingRequestInput }
  | { operation: "group"; input: GroupSlotsByDayInput };

type GoldenFixture = FixtureOperation & {
  provenance: string[];
  notes: string;
  expected: unknown;
};

/** Reads the committed oracle shared by all three process-zone projects. */
export function loadSlotGoldens(): Array<{ name: string; fixture: GoldenFixture }> {
  const directory = new URL("../fixtures/slots/", import.meta.url);
  const names = readdirSync(directory).filter((name) => name.endsWith(".json"));

  return names.sort().map((name) => ({
    name,
    fixture: JSON.parse(readFileSync(new URL(name, directory), "utf8")) as GoldenFixture,
  }));
}

/** Freezes JSON records recursively so every fixture also checks caller immutability. */
export function freezeSlotGolden(value: unknown): void {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) {
      freezeSlotGolden(child);
    }

    Object.freeze(value);
  }
}

/** Executes a fixture and captures only the stable public error contract. */
export function evaluateSlotGolden(fixture: GoldenFixture): unknown {
  try {
    switch (fixture.operation) {
      case "generate":
        return generateSlots(fixture.input);
      case "validate":
        return validateBookingRequest(fixture.input);
      case "group":
        return groupSlotsByDay(fixture.input);
    }
  } catch (error) {
    if (!(error instanceof BookingError)) {
      throw error;
    }

    return { error: { code: error.code, details: error.details } };
  }
}
