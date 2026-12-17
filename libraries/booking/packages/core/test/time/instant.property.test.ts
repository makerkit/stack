import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";
import { fromEpochMs, parseInstant, toEpochMs } from "../../src/time/instant.ts";
import { assertProperty } from "../arbitraries/config.ts";
import { epochMsArb, offsetArb } from "../arbitraries/instants.ts";

describe("instant properties", () => {
  it("P6: epoch milliseconds round-trip exactly and canonical strings are byte-stable", () => {
    assertProperty(
      fc.property(epochMsArb, (ms) => {
        const canonical = fromEpochMs(ms);
        expect(toEpochMs(canonical)).toBe(ms);
        expect(parseInstant(canonical)).toBe(canonical);
        expect(parseInstant(new Date(ms))).toBe(canonical);
        expect(canonical).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }),
    );
  });

  it("P6: rendering the same instant with a different offset preserves its milliseconds", () => {
    assertProperty(
      fc.property(epochMsArb, offsetArb, (ms, offset) => {
        const localMs = ms + offset * 60_000;
        // Offsets can place boundary instants outside the four-digit local-year grammar.
        fc.pre(localMs >= -62135596800000 && localMs <= 253402300799999);
        const local = new Date(localMs).toISOString().slice(0, -1);
        const magnitude = Math.abs(offset);
        const hours = String(Math.floor(magnitude / 60)).padStart(2, "0");
        const minutes = String(magnitude % 60).padStart(2, "0");
        const rendered = `${local}${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
        expect(toEpochMs(rendered)).toBe(ms);
        expect(parseInstant(rendered)).toBe(fromEpochMs(ms));
      }),
    );
  });
});
