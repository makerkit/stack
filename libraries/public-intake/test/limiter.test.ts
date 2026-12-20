import { describe, expect, it } from "vite-plus/test";

import { isRefusal, refusalResponse } from "../src/index.ts";
import { post, setup } from "./support.ts";

const rule = { key: "dest_1", limit: 10, windowSeconds: 30 };

describe.each(["unavailable", "throw"] as const)("a limiter that is %s", (failure) => {
  it("refuses when failing closed", async () => {
    const { guard, limiterReturns } = setup();
    limiterReturns(failure);

    const result = await guard.consume({ ...rule, failClosed: true });

    expect(isRefusal(result) && result.kind).toBe("rate_limited");
  });

  it("allows, with a degraded warning, when failing open", async () => {
    const { guard, limiterReturns, events } = setup();
    limiterReturns(failure);

    const result = await guard.consume({ ...rule, failClosed: false });

    expect(result).toBeNull();
    expect(events).toEqual([
      {
        level: "warn",
        outcome: "degraded",
        guard: "rate_limit",
        reason: "limiter_unavailable",
      },
    ]);
  });

  it("lets the ingress perimeter through (it always fails open)", async () => {
    const { guard, limiterReturns } = setup();
    limiterReturns(failure);

    expect(await guard.ingress(post("{}"), "203.0.113.7")).toBeNull();
  });
});

describe("rate limits", () => {
  it("refuses a denied request whether or not it fails closed, with Retry-After", async () => {
    const { guard, limiterReturns } = setup();
    limiterReturns("denied");

    const open = await guard.consume({ ...rule, failClosed: false });
    const ingress = await guard.ingress(post("{}"), "203.0.113.7");

    expect(isRefusal(open)).toBe(true);
    const response = refusalResponse(open as never);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(refusalResponse(ingress as never).headers.get("retry-after")).toBe("60");
  });

  it("allows when the limiter allows", async () => {
    const { guard } = setup();
    expect(await guard.consume({ ...rule, failClosed: true })).toBeNull();
  });
});
