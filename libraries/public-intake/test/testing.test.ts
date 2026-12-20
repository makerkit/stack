import { describe, expect, it } from "vite-plus/test";

import { createIntakeGuard, DEFAULT_TOKEN_TTL_SECONDS, isRefusal } from "../src/index.ts";
import { createTestPublicIntake, TEST_CLAIMS, TEST_ORIGIN, TEST_SECRETS } from "../src/testing.ts";
import { START } from "./support.ts";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";

describe("defaults", () => {
  it("expires tokens after 15 minutes unless told otherwise", async () => {
    const clock = fakeClock(START);
    const guard = createIntakeGuard({
      secrets: TEST_SECRETS,
      limiter: { consume: async () => "allowed" },
      ingress: { limit: 60, windowSeconds: 60 },
      log: () => undefined,
      clock,
    });
    const token = await guard.mintToken({ ...TEST_CLAIMS });

    clock.advance(DEFAULT_TOKEN_TTL_SECONDS * 1000 - 1);
    expect(isRefusal(await guard.verifyToken(token, {}))).toBe(false);
    clock.advance(1);
    expect(isRefusal(await guard.verifyToken(token, {}))).toBe(true);
  });

  it("gives every token minted without a session a fresh one", async () => {
    const { guard } = createTestPublicIntake();
    const { session: _session, ...claims } = TEST_CLAIMS;
    const sessions = new Set<string>();

    for (let i = 0; i < 3; i++) {
      const verified = await guard.verifyToken(await guard.mintToken(claims), {});
      if (isRefusal(verified)) throw new Error("expected claims");
      sessions.add(verified.session);
    }

    expect(sessions.size).toBe(3);
  });
});

describe("createTestPublicIntake helpers", () => {
  it("mints test tokens with overrides", async () => {
    const { guard, token } = createTestPublicIntake();

    const verified = await guard.verifyToken(await token({ version: "2" }), {
      ...TEST_CLAIMS,
      version: "2",
    });

    expect(isRefusal(verified)).toBe(false);
  });

  it("builds browser-like requests", async () => {
    const { request } = createTestPublicIntake();

    const json = request({ a: 1 });
    const raw = request("not json", {
      origin: null,
      url: "https://x.test/y",
      headers: { "x-a": "1" },
    });
    const get = request(undefined, { method: "GET", origin: "https://other.example" });

    expect(json.method).toBe("POST");
    expect(json.headers.get("origin")).toBe(TEST_ORIGIN);
    expect(json.headers.get("content-type")).toBe("application/json");
    expect(await json.text()).toBe('{"a":1}');
    expect(raw.headers.has("origin")).toBe(false);
    expect(raw.headers.get("x-a")).toBe("1");
    expect(raw.url).toBe("https://x.test/y");
    expect(await raw.text()).toBe("not json");
    expect(get.method).toBe("GET");
    expect(get.body).toBeNull();
  });
});
