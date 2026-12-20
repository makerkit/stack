import { describe, expect, it } from "vite-plus/test";

import { SPAM_MIN_MS_SINCE_ISSUE, spamVerdict } from "../src/index.ts";

const human = {
  honeypot: false,
  msSinceIssue: SPAM_MIN_MS_SINCE_ISSUE,
  burst: false,
  duplicate: false,
};

describe("spamVerdict", () => {
  it.each([
    ["a person", "accept", {}],
    ["a filled honeypot", "reject", { honeypot: true }],
    [
      "a filled honeypot, fast and in a burst",
      "reject",
      { honeypot: true, msSinceIssue: 10, burst: true },
    ],
    ["1 ms under the minimum time", "hold", { msSinceIssue: SPAM_MIN_MS_SINCE_ISSUE - 1 }],
    ["a burst", "hold", { burst: true }],
    ["duplicate content", "hold", { duplicate: true }],
    ["a negative interval (clock skew)", "hold", { msSinceIssue: -5_000 }],
    ["a NaN interval", "hold", { msSinceIssue: Number.NaN }],
    ["an infinite interval", "hold", { msSinceIssue: Number.POSITIVE_INFINITY }],
  ] as const)("%s → %s", (_, verdict, signals) => {
    expect(spamVerdict({ ...human, ...signals })).toBe(verdict);
  });
});
