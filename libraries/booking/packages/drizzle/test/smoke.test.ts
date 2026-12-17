import { describe, expect, it } from "vite-plus/test";
import * as entry from "../src/index.ts";
import * as schema from "../src/schema.ts";
describe("drizzle smoke", () => {
  it("runs under TZ=UTC", () => {
    expect(process.env.TZ).toBe("UTC");
  });

  it("loads its entry points", () => {
    expect(typeof entry).toBe("object");
    expect(typeof schema).toBe("object");
  });
});
