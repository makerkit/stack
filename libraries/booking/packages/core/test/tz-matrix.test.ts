import { describe, expect, inject, it } from "vite-plus/test";

declare module "vite-plus/test" {
  interface ProvidedContext {
    expectedTz: string;
  }
}

// Each Vitest project provides the zone its task is expected to run under
// (see vite.config.ts). If TZ were stripped, both assertions fail.
describe("TZ matrix", () => {
  const expected = inject("expectedTz");

  it("runs under the zone its project expects", () => {
    expect(expected).toBeTypeOf("string");
    expect(process.env.TZ).toBe(expected);
    // ICU may report a canonical alias (Asia/Kolkata -> Asia/Calcutta), so
    // compare against the canonical form of the expected zone.
    const canonical = new Intl.DateTimeFormat("en-US", { timeZone: expected }).resolvedOptions()
      .timeZone;
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(canonical);
  });
});
