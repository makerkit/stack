import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import { assertProperty } from "./arbitraries/config.ts";

describe("property tests use the shared config", () => {
  it("string concatenation adds lengths", () => {
    assertProperty(
      fc.property(fc.string(), fc.string(), (a, b) => {
        expect((a + b).length).toBe(a.length + b.length);
      }),
    );
  });
});
