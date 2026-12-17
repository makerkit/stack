import { describe, expect, it } from "vite-plus/test";
import * as entry from "../src/index.ts";
describe("testing smoke", () => {
  it("runs under TZ=UTC", () => {
    expect(process.env.TZ).toBe("UTC");
  });

  it("loads its entry points", () => {
    expect(typeof entry).toBe("object");
  });
});
