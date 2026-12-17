import { describe, expect, it } from "vite-plus/test";
import * as entry from "../src/index.ts";
describe("core smoke", () => {
  it("loads its entry points", () => {
    expect(typeof entry).toBe("object");
  });
});
