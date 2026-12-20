import { describe, expect, it } from "vite-plus/test";

import { createIntakeGuard, isRefusal, workersRateLimiter } from "../src/index.ts";
import type { WorkersRateLimitBinding } from "../src/index.ts";
import { TEST_SECRETS } from "../src/testing.ts";

function binding(answer: boolean | "throw") {
  const keys: Array<string> = [];
  const limit: WorkersRateLimitBinding["limit"] = async ({ key }) => {
    keys.push(key);
    if (answer === "throw") throw new Error("binding down");
    return { success: answer };
  };
  return { binding: { limit }, keys };
}

describe("workersRateLimiter", () => {
  it("sends each rule to the binding configured with its limit and period", async () => {
    const perIp = binding(true);
    const perSession = binding(false);
    const limiter = workersRateLimiter({ "60/60": perIp.binding, "10/60": perSession.binding });

    expect(await limiter.consume({ key: "ip:1", limit: 60, windowSeconds: 60 })).toBe("allowed");
    expect(await limiter.consume({ key: "session:s", limit: 10, windowSeconds: 60 })).toBe(
      "denied",
    );
    expect(perIp.keys).toEqual(["ip:1"]);
    expect(perSession.keys).toEqual(["session:s"]);
  });

  it("answers unavailable for a rule with no binding, or a binding that throws", async () => {
    const limiter = workersRateLimiter({ "10/60": binding("throw").binding });

    expect(await limiter.consume({ key: "k", limit: 10, windowSeconds: 60 })).toBe("unavailable");
    expect(await limiter.consume({ key: "k", limit: 11, windowSeconds: 60 })).toBe("unavailable");
  });

  it("makes a misconfigured write limit refuse instead of passing", async () => {
    const guard = createIntakeGuard({
      secrets: TEST_SECRETS,
      limiter: workersRateLimiter({ "60/60": binding(true).binding }),
      ingress: { limit: 60, windowSeconds: 60 },
      log: () => undefined,
    });

    const result = await guard.consume({ key: "k", limit: 5, windowSeconds: 60, failClosed: true });

    expect(isRefusal(result) && result.kind).toBe("rate_limited");
  });
});
