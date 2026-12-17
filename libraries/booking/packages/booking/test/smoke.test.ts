import { describe, expect, it } from "vite-plus/test";
import * as entry from "../src/index.ts";
import * as adapter from "../src/adapter.ts";
import * as memory from "../src/memory.ts";

describe("booking smoke", () => {
  it("runs under TZ=UTC", () => {
    expect(process.env.TZ).toBe("UTC");
  });

  it("loads its entry points", () => {
    expect(typeof entry).toBe("object");
    expect(typeof adapter).toBe("object");
    expect(typeof memory).toBe("object");
  });
});
