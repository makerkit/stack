import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import {
  DEFAULT_NUM_RUNS,
  assertProperty,
  propertyParameters,
  resolveNumRuns,
  resolveSeed,
} from "./config.ts";

// A property that is false for almost every input, so it fails on the first run.
const failingProperty = fc.property(fc.integer(), (n) => n < 0);

describe("resolveNumRuns", () => {
  it("defaults to 1000 when FC_NUM_RUNS is unset or blank", () => {
    expect(DEFAULT_NUM_RUNS).toBe(1000);
    expect(resolveNumRuns({})).toBe(1000);
    expect(resolveNumRuns({ FC_NUM_RUNS: "" })).toBe(1000);
    expect(resolveNumRuns({ FC_NUM_RUNS: "   " })).toBe(1000);
  });

  it("reads FC_NUM_RUNS", () => {
    expect(resolveNumRuns({ FC_NUM_RUNS: "5" })).toBe(5);
    expect(resolveNumRuns({ FC_NUM_RUNS: " 250 " })).toBe(250);
  });

  it.each(["0", "-3", "abc", "1.5", "1e3", "5 runs"])("throws on invalid value %j", (value) => {
    expect(() => resolveNumRuns({ FC_NUM_RUNS: value })).toThrow(/FC_NUM_RUNS/);
  });
});

describe("resolveSeed", () => {
  it("is undefined when unset", () => {
    expect(resolveSeed({})).toBeUndefined();
  });

  it("reads FC_SEED as an integer and rejects anything else", () => {
    expect(resolveSeed({ FC_SEED: "42" })).toBe(42);
    expect(resolveSeed({ FC_SEED: "-7" })).toBe(-7);
    expect(() => resolveSeed({ FC_SEED: "seed" })).toThrow(/FC_SEED/);
  });
});

describe("propertyParameters", () => {
  it("applies FC_NUM_RUNS and FC_SEED from the environment", () => {
    const params = propertyParameters({}, { FC_NUM_RUNS: "5", FC_SEED: "9" });
    expect(params.numRuns).toBe(5);
    expect(params.seed).toBe(9);
    expect(params.verbose).toBe(1);
  });

  it("lets explicit overrides win over the environment", () => {
    const params = propertyParameters({ numRuns: 3, seed: 1 }, { FC_NUM_RUNS: "5", FC_SEED: "9" });
    expect(params.numRuns).toBe(3);
    expect(params.seed).toBe(1);
  });

  it("runs exactly numRuns executions", () => {
    const details = fc.check(
      fc.property(fc.nat(), () => true),
      propertyParameters({}, { FC_NUM_RUNS: "5" }),
    );
    expect(details.failed).toBe(false);
    expect(details.numRuns).toBe(5);
  });
});

describe("failure reporting", () => {
  it("fc.check reports the seed and path of a failing run", () => {
    const details = fc.check(failingProperty, propertyParameters({ seed: 42 }, {}));
    expect(details.failed).toBe(true);
    expect(details.seed).toBe(42);
    expect(typeof details.counterexamplePath).toBe("string");
  });

  it("the error thrown by assertProperty contains seed and path", () => {
    let message = "";
    try {
      assertProperty(failingProperty, { seed: 42 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/seed/);
    expect(message).toMatch(/path/);
    expect(message).toMatch(/seed: 42/);
  });

  it("a failing seed replays to the same failure", () => {
    const first = fc.check(failingProperty, propertyParameters({ seed: 7 }, {}));
    const replay = fc.check(failingProperty, propertyParameters({ seed: first.seed }, {}));
    expect(replay.counterexamplePath).toBe(first.counterexamplePath);
  });
});
