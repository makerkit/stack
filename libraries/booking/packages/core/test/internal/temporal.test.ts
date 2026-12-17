import { describe, expect, it } from "vite-plus/test";
import { Temporal } from "../../src/internal/temporal.ts";

describe("internal Temporal wrapper", () => {
  it("always uses the polyfill, never the runtime's native Temporal (I5)", () => {
    const native = (globalThis as { Temporal?: unknown }).Temporal;
    expect(Temporal).toBeDefined();
    expect(Temporal).not.toBe(native);
  });
});
