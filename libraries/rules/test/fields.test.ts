import { expect, test } from "vite-plus/test";
import {
  compileRules,
  isRulesError,
  RulesError,
  type RuleField,
  type RuleDefinition,
} from "@makerkit/rules";

const condition = (operator: string, ...values: string[]) => ({ field: "value", operator, values });
function single<T>(field: RuleField<T>, operator: string, ...values: string[]) {
  const definition = {
    version: 1,
    fallback: "miss",
    rules: [
      {
        id: "test",
        name: "Example",
        enabled: true,
        outcome: "match",
        when: { match: "all", rules: [condition(operator, ...values)] },
      },
    ],
  };
  const decide = compileRules(definition, {
    revision: "1",
    outcomes: ["match", "miss"],
    fields: { value: field },
  });
  return (record: T) => decide(record, "1").outcome;
}

test("decimal comparisons preserve signs, scales and cents outside safe integer range", () => {
  const amount = { type: "currency", read: (raw: string | bigint | number | null) => raw } as const;
  const between = single(amount, "between", "-0.0100", "9007199254740993.07");
  expect(between("-0.01001")).toBe("miss");
  expect(between(-0.01)).toBe("match");
  expect(between("9007199254740993.070")).toBe("match");
  expect(between("9007199254740993.071")).toBe("miss");
  expect(between(9007199254740993n)).toBe("match");
  expect(between(null)).toBe("miss");
  expect(single(amount, "eq", "0")("-0.000")).toBe("match");
  expect(single(amount, "neq", "7.00")(null)).toBe("miss");
  expect(single(amount, "gte", "7.00")("07")).toBe("match");
  expect(single(amount, "lt", "7.00")(7)).toBe("miss");
  expect(single(amount, "lte", "7.00")(7)).toBe("match");
  expect(single(amount, "gt", "7.00")("7.000000001")).toBe("match");
});

test("invalid numbers never match by accident, including presence tests", () => {
  const amount = { type: "number", read: (value: number | string) => value } as const;
  for (const check of [
    single(amount, "gte", "0"),
    single(amount, "notNull"),
    single(amount, "notEmpty"),
  ]) {
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2 ** 53,
      1e-7,
      "1e-7",
      "",
      " ",
      "1".repeat(513),
    ]) {
      expect(() => check(value)).toThrow(RulesError);
    }
  }
});

test("null, empty and unset fields remain distinct across scalar types", () => {
  const text = { type: "text", read: (raw: string | null) => raw } as const;
  expect(single(text, "empty")(null)).toBe("match");
  expect(single(text, "empty")("")).toBe("match");
  expect(single(text, "notEmpty")(" ")).toBe("match");
  expect(single(text, "notNull")("")).toBe("match");
  expect(single(text, "isNull")("")).toBe("miss");
  expect(single(text, "notContains", "x")(null)).toBe("miss");
  expect(single(text, "startsWith", "S")("sENT")).toBe("match");
  expect(single(text, "endsWith", "nt")("SENT")).toBe("match");
  expect(single(text, "contains", "%_")("sent %_")).toBe("match");
  const choice = { ...text, type: "select", values: ["Open", "Sent"] } as const;
  expect(single(choice, "in", "Open", "Sent")("open")).toBe("miss");
  expect(single(choice, "notIn", "Open")("Sent")).toBe("match");
  const flag = { type: "boolean", read: (raw: boolean | null) => raw } as const;
  expect(single(flag, "false")(false)).toBe("match");
  expect(single(flag, "false")(null)).toBe("miss");
  expect(single(flag, "notNull")(false)).toBe("match");
});

test("a missing or mistyped reader result cannot satisfy a presence check", () => {
  for (const value of [undefined, {}, true, 5, Promise.resolve("present")]) {
    const bad = { type: "text", read: () => value } as unknown as RuleField<unknown>;
    for (const op of ["notEmpty", "empty", "isNull", "notNull", "eq"]) {
      const run = op === "eq" ? single(bad, op, "x") : single(bad, op);
      expect(() => run(null)).toThrow(RulesError);
    }
  }
});

test("the host can resolve dates against a fixed clock without implicit parsing", () => {
  const clock = { epochDay: 14 };
  const yesterday = single(
    {
      type: "date",
      operators: ["during"],
      compile: ({ values }) => {
        if (values[0] !== "yesterday") throw new Error("Unavailable");
        const day = clock.epochDay - 1;
        return (row: { day: number }) => row.day === day;
      },
    },
    "during",
    "yesterday",
  );
  clock.epochDay++;
  expect(yesterday({ day: 13 })).toBe("match");
  expect(yesterday({ day: 14 })).toBe("miss");
});

test("invalid compilers and unavailable operator bindings stop before evaluation", () => {
  const match = () => true;
  for (const bad of [
    { type: "date", read: () => "2027-01-01" },
    { type: "date", operators: ["during"], read: () => "", compile: () => match },
    { type: "date", compile: () => match },
    { type: "date", operators: ["during"], compile: () => "not a predicate" },
  ]) {
    expect(() => single(bad as unknown as RuleField<unknown>, "during", "today")).toThrow(
      RulesError,
    );
  }
});

test("a host decoder failure or invalid predicate cannot escape as a match or leak details", () => {
  const custom = { type: "text", operators: ["eq"], compile: () => () => true } as const;
  const fail = () => {
    throw new Error("unavailable private value");
  };
  for (const patch of [{ compile: fail }, { validateValue: fail }]) {
    try {
      single({ ...custom, ...patch }, "eq", "unavailable private value");
      expect.fail("accepted invalid definition");
    } catch (error) {
      expect(isRulesError(error, "INVALID_INPUT")).toBe(true);
      expect(JSON.stringify(error)).not.toContain("private value");
    }
  }
  for (const test of [() => "truthy", () => Promise.resolve(false), fail]) {
    const run = single(
      { ...custom, compile: () => test } as unknown as RuleField<unknown>,
      "eq",
      "x",
    );
    try {
      run(null);
      expect.fail("accepted a failing predicate");
    } catch (error) {
      expect(isRulesError(error, "EVALUATION_FAILED")).toBe(true);
      expect(JSON.stringify(error)).not.toContain("private value");
    }
  }
});

test("later input mutation cannot change the compiled comparisons or trace", () => {
  const values = ["yes"];
  const definition: RuleDefinition = {
    version: 1,
    fallback: "no",
    rules: [
      {
        id: "test",
        name: "Match",
        enabled: true,
        outcome: "yes",
        when: {
          match: "all",
          rules: [{ field: "value", operator: "in", values }],
        },
      },
    ],
  };
  const field = { type: "select" as const, read: (row: string) => row };
  const decide = compileRules(definition, {
    revision: "1",
    outcomes: ["yes", "no"],
    fields: { value: field },
  });
  field.read = () => "no";
  values[0] = "no";
  decide("yes", "1").trace.length = 0;
  expect(decide("yes", "1")).toMatchObject({
    outcome: "yes",
    trace: [{ id: "test", status: "selected" }],
  });
});

test("a malformed value allowlist cannot turn exact membership into substring matching", () => {
  for (const values of ["premium", null, "", false]) {
    const field = { type: "select", values, read: () => "rem" };
    expect(() => single(field as unknown as RuleField<unknown>, "eq", "rem")).toThrow(RulesError);
  }
});

test("an accidentally async host callback refuses the decision without a second unhandled rejection", () => {
  const fail = async () => {
    throw new Error("callback failed");
  };
  const field = (overrides: object) =>
    ({ type: "text", operators: ["eq"], ...overrides }) as unknown as RuleField<unknown>;
  expect(() => single(field({ compile: fail }), "eq", "x")).toThrow(RulesError);
  for (const binding of [{ read: fail }, { compile: () => fail }]) {
    const run = single(field(binding), "eq", "x");
    expect(() => run(null)).toThrow(RulesError);
  }
});
