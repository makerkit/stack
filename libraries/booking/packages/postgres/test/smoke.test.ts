import { describe, expect, it } from "vite-plus/test";
import * as entry from "../src/index.ts";
import * as migrations from "../src/migrations.ts";
describe("postgres smoke", () => {
  it("runs under TZ=UTC", () => {
    expect(process.env.TZ).toBe("UTC");
  });

  it("loads its entry points", () => {
    expect(typeof entry).toBe("object");
    expect(typeof migrations).toBe("object");
  });
});
