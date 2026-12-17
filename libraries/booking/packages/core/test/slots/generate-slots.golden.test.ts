import { describe, expect, it } from "vite-plus/test";
import { evaluateSlotGolden, freezeSlotGolden, loadSlotGoldens } from "./slot-golden-fixtures.ts";

// C-case adaptations and authored N-cases are documented in fixtures/slots/README.md.
const fixtures = loadSlotGoldens();

describe("canonical slot goldens (ADR-0005/0006; I5/I6/S1)", () => {
  it("loads the 23 curated scenarios", () => {
    expect(fixtures).toHaveLength(23);
  });

  for (const { name, fixture } of fixtures) {
    it(`${name}: ${fixture.provenance.join(" / ")}`, () => {
      const before = JSON.stringify(fixture.input);
      freezeSlotGolden(fixture.input);

      expect(evaluateSlotGolden(fixture)).toEqual(fixture.expected);
      expect(evaluateSlotGolden(fixture)).toEqual(fixture.expected);
      expect(JSON.stringify(fixture.input)).toBe(before);
    });
  }
});
