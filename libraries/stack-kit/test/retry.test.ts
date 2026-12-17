import { describe, expect, test } from "vite-plus/test";
import {
  defaultRetryPolicy,
  isPermanentFailure,
  isStackError,
  PermanentFailure,
  retryDelay,
} from "../src/index.ts";
import type { RetryPolicy } from "../src/index.ts";

describe("retryDelay", () => {
  test("the default policy waits 30 s, 1, 2 and 4 min, then gives up after five attempts", () => {
    const delays = [1, 2, 3, 4, 5].map((attempt) => retryDelay(defaultRetryPolicy, attempt));
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, null]);
  });

  test("delays grow exponentially and are capped", () => {
    const policy: RetryPolicy = {
      maxAttempts: 100,
      initialDelayMs: 1_000,
      maxDelayMs: 10_000,
      multiplier: 3,
    };
    expect(retryDelay(policy, 1)).toBe(1_000);
    expect(retryDelay(policy, 2)).toBe(3_000);
    expect(retryDelay(policy, 3)).toBe(9_000);
    expect(retryDelay(policy, 4)).toBe(10_000);
    // A huge exponent overflows to Infinity and still yields the cap.
    expect(retryDelay(policy, 99)).toBe(10_000);
  });

  test("a zero initial delay stays zero at attempts whose growth overflows to Infinity", () => {
    const policy: RetryPolicy = {
      maxAttempts: 2_000,
      initialDelayMs: 0,
      maxDelayMs: 10_000,
      multiplier: 2,
    };
    expect(retryDelay(policy, 1)).toBe(0);
    expect(retryDelay(policy, 1_500)).toBe(0);
  });

  test("maxAttempts 1 disables retries", () => {
    expect(retryDelay({ ...defaultRetryPolicy, maxAttempts: 1 }, 1)).toBeNull();
  });

  test("a multiplier of 1 gives a constant delay", () => {
    expect(retryDelay({ ...defaultRetryPolicy, multiplier: 1 }, 4)).toBe(30_000);
  });

  test.each([
    [{ maxAttempts: 0 }, "retry.maxAttempts"],
    [{ maxAttempts: 1.5 }, "retry.maxAttempts"],
    [{ initialDelayMs: -1 }, "retry.initialDelayMs"],
    [{ maxDelayMs: 10 }, "retry.maxDelayMs"],
    [{ multiplier: 0.5 }, "retry.multiplier"],
    [{ multiplier: Number.NaN }, "retry.multiplier"],
  ])("rejects a malformed policy %j", (override, path) => {
    expect(() => retryDelay({ ...defaultRetryPolicy, ...override }, 1)).toThrow(
      expect.objectContaining({
        code: "INVALID_INPUT",
        details: expect.objectContaining({ path }),
      }),
    );
  });

  test.each([0, -1, 1.5, Number.NaN])("rejects attempt %d", (attempt) => {
    expect(() => retryDelay(defaultRetryPolicy, attempt)).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });
});

describe("PermanentFailure", () => {
  test("is a non-retryable StackError recognized by its guard", () => {
    const failure: unknown = new PermanentFailure("Recipient rejected.", {
      details: { status: 550 },
    });
    expect(isPermanentFailure(failure)).toBe(true);
    expect(isStackError(failure, "PERMANENT_FAILURE")).toBe(true);
    expect(failure).toMatchObject({
      name: "PermanentFailure",
      retryable: false,
      details: { status: 550 },
    });
    expect(isPermanentFailure(new Error("transient"))).toBe(false);
  });

  test("has a default message", () => {
    expect(new PermanentFailure().message).toBe("The operation failed permanently.");
  });
});
