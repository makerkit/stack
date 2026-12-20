import { describe, expect, it } from "vite-plus/test";

import { requestOrigin, isRefusal } from "../src/index.ts";
import { post, setup } from "./support.ts";

const allowed = ["https://founder.example", "https://www.founder.example:8443/"];

function check(headers: Record<string, string>, requireHeader = true) {
  return setup().guard.checkOrigin(post("{}", headers), allowed, {
    requireHeader,
  });
}

describe("checkOrigin", () => {
  it("accepts an exact allowed origin, normalizing case and default port", () => {
    expect(check({ origin: "https://founder.example" })).toBeNull();
    expect(check({ origin: "https://FOUNDER.example:443" })).toBeNull();
    expect(check({ origin: "https://www.founder.example:8443" })).toBeNull();
  });

  it("refuses a different origin, scheme, port or subdomain", () => {
    for (const origin of [
      "https://evil.example",
      "http://founder.example",
      "https://founder.example:8443",
      "https://shop.founder.example",
      "https://founder.example.evil.example",
      "null",
      "blob:https://founder.example/1b2c",
    ]) {
      expect(isRefusal(check({ origin }))).toBe(true);
    }
  });

  it("falls back to Referer only when Origin is absent", () => {
    expect(check({ referer: "https://founder.example/pricing?plan=pro" })).toBeNull();
    expect(isRefusal(check({ referer: "https://evil.example/" }))).toBe(true);
    expect(
      isRefusal(
        check({
          origin: "https://evil.example",
          referer: "https://founder.example/pricing",
        }),
      ),
    ).toBe(true);
  });

  it("refuses both headers absent only when a header is required", () => {
    expect(isRefusal(check({}, true))).toBe(true);
    expect(check({}, false)).toBeNull();
  });

  it("reports the origin a token should be bound to", () => {
    expect(requestOrigin(post("{}", { origin: "https://Founder.example" }))).toBe(
      "https://founder.example",
    );
    expect(requestOrigin(post("{}", { referer: "https://founder.example/a/b?c" }))).toBe(
      "https://founder.example",
    );
    expect(requestOrigin(post("{}"))).toBeNull();
  });
});
