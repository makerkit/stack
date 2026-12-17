import { describe, expect, inject, it } from "vite-plus/test";
import { toLocalParts } from "../../src/presentation/to-local-parts.ts";
import { evaluateSlotGolden, loadSlotGoldens } from "../slots/slot-golden-fixtures.ts";

const fixtures = loadSlotGoldens();

describe("P19: byte-identical slot serialization across the process TZ matrix (I5)", () => {
  it("uses the process zone configured for this project", () => {
    expect(process.env.TZ).toBe(inject("expectedTz"));
  });

  // Every project compares against the same committed bytes, not an expectation
  // recomputed using the engine or the current process zone.
  for (const { name, fixture } of fixtures) {
    it(`${name}: serialized generation, validation or grouping`, () => {
      expect(JSON.stringify(evaluateSlotGolden(fixture))).toBe(JSON.stringify(fixture.expected));
    });
  }

  it("N2 serializes repeated local labels with distinct offset identities", () => {
    const parts = ["2026-11-01T05:00:12.345Z", "2026-11-01T06:00:12.345Z"].map((instant) =>
      toLocalParts({ instant, timeZone: "America/New_York" }),
    );

    expect(JSON.stringify(parts)).toBe(
      '[{"date":"2026-11-01","time":"01:00","second":12,"millisecond":345,"offset":"-04:00","timeZone":"America/New_York"},{"date":"2026-11-01","time":"01:00","second":12,"millisecond":345,"offset":"-05:00","timeZone":"America/New_York"}]',
    );
  });
});
