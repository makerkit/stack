import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { expandSchedule } from "../../src/index.ts";
import type { ExpandScheduleInput, ExpandScheduleResult } from "../../src/index.ts";

interface GoldenFixture {
  provenance: string[];
  input: ExpandScheduleInput;
  expected: ExpandScheduleResult;
}

const directory = new URL("../fixtures/schedule-expansion/", import.meta.url);
const fixtures = readdirSync(directory)
  .filter((name) => name.endsWith(".json"))
  .sort()
  .map((name) => ({
    name,
    fixture: JSON.parse(readFileSync(new URL(name, directory), "utf8")) as GoldenFixture,
  }));

// Every existing TZ project includes this file and uses the same committed output.
describe("canonical schedule expansion goldens (ADR-0002/0012/0017; EC023)", () => {
  it("loads the ten canonical fixtures", () => {
    expect(fixtures).toHaveLength(10);
  });

  for (const { name, fixture } of fixtures) {
    it(`${name}: ${fixture.provenance.join(" / ")}`, () => {
      const result = expandSchedule(fixture.input);
      expect(result).toEqual(fixture.expected);
      expect(JSON.stringify(result)).toBe(JSON.stringify(fixture.expected));
    });
  }
});
