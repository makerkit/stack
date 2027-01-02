import { expect, test } from "vite-plus/test";
import {
  isViewsError,
  validateDefinition,
  validateGroup,
  validateQuery,
  ViewsError,
} from "@makerkit/views";
import { compileView, compileWhere } from "@makerkit/views/drizzle";
import { sql } from "drizzle-orm";

const fields = {
  score: { type: "number", operators: ["between", "gt"] },
  tier: { type: "status", values: ["paid", "free"] },
  ref: { type: "relation", validateValue: (id: string) => id === " 42" },
  retired: { type: "text", disabled: true },
  date: { type: "dateTime" },
} as const;

const all = (...rules: unknown[]) => ({ match: "all", rules });
const condition = (field: string, operator: string, ...values: string[]) => ({
  field,
  operator,
  values,
});
const valid = condition("score", "gt", "9007199254740993");
const query = { version: 1, where: all(valid), sort: [], scope: "", search: "" };
const definition = { version: 1, includeSearch: false, query };

test("definitions are detached from the request, rechecked on read and scoped to the shared format", () => {
  const saved = structuredClone(definition);
  const result = validateDefinition(saved, { fields });
  saved.query.where.rules.length = 0;
  expect(result).toEqual(definition);
  expect(() => validateDefinition(result, { fields: {} })).toThrow(ViewsError);
  expect(() => validateDefinition({ ...result, version: 2 }, { fields })).toThrow(ViewsError);
  expect(() =>
    validateDefinition(
      { ...result, query: { ...query, search: "private" } },
      { fields, allowSearch: true },
    ),
  ).toThrow(ViewsError);
  expect(() => validateDefinition({ ...result, owner: "me" }, { fields })).toThrow(ViewsError);
  const presented = { ...result, presentation: "board" };
  expect(() => validateDefinition(presented, { fields })).toThrow(ViewsError);
  expect(
    validateDefinition(presented, {
      fields,
      parsePresentation: (raw) => (raw === "board" ? "board" : "table"),
    }),
  ).toEqual(presented);
});

test("only exposed query controls are available", () => {
  const full = { ...query, sort: [{ id: "cost", desc: true }], scope: "finished", search: "demo" };
  const options = { fields, allowSearch: true, sortKeys: ["cost"], scopes: ["finished"] };
  expect(validateQuery(full, options)).toEqual(full);
  for (const override of [{ sortKeys: [] }, { scopes: [] }, { allowSearch: false }]) {
    expect(() => validateQuery(full, { ...options, ...override })).toThrow(ViewsError);
  }
  expect(() => validateQuery({ ...full, sort: [...full.sort, ...full.sort] }, options)).toThrow(
    ViewsError,
  );
});

test("a presentation decoder cannot leak its input through the validation error", () => {
  const saved = { ...definition, presentation: "private layout" };
  try {
    validateDefinition(saved, {
      fields,
      parsePresentation: (input) => {
        throw new Error(String(input));
      },
    });
    expect.fail("accepted an invalid presentation");
  } catch (error) {
    expect(isViewsError(error, "INVALID_INPUT")).toBe(true);
    expect(String(error)).not.toContain("private layout");
  }
});

test("a valid local date may still be out of range after conversion to UTC", () => {
  const date = { ...fields.date, zone: "Etc/GMT-2", column: sql`start` };
  const options = { fields: { date }, now: new Date(0) };
  for (const rule of [
    condition("date", "on", "0001-01-01"),
    condition("date", "atInstant", "0001-01-01T02:00:00+09:00"),
  ])
    expect(() => compileWhere(all(rule), options)).toThrow(ViewsError);
});

test("the validated operator type excludes unknown query verbs", () => {
  const result = validateQuery(query, { fields });
  const first = result.where.rules[0]!;
  if ("rules" in first) throw new Error("expected a condition");
  // @ts-expect-error An arbitrary string cannot be a validated operator.
  const invalid: typeof first.operator = "notAnOperator";
  expect(first.operator).not.toBe(invalid);
});

test("numeric ordering preserves low digits and reference checks preserve spaces", () => {
  const low = "123456789012345.0000000001";
  const high = "123456789012345.0000000002";
  const group = all(condition("score", "between", low, high), condition("ref", "in", " 42"));
  expect(validateGroup(group, { fields })).toEqual(group);
  expect(() => validateGroup(all(condition("score", "between", high, low)), { fields })).toThrow(
    ViewsError,
  );
  expect(() => validateGroup(all(condition("ref", "eq", "42")), { fields })).toThrow(ViewsError);
});

test("a malformed alternative never widens a group or leaks its input", () => {
  for (const branch of [
    all(),
    { match: "any", rules: [] },
    condition("retired", "eq", "private"),
    condition("tier", "in", "free", "private"),
    condition("tier", "in", ...Array<string>(51).fill("free")),
    condition("tier", "in"),
    condition("score", "eq", "1"),
    condition("score", "gt", "1e9"),
    condition("score", "between", "3"),
    condition("date", "on", "2027-02-29"),
    condition("date", "during", "custom"),
    condition("date", "atInstant", "2027-01-01T20:00"),
    condition("date", "betweenInstants", "2027-01-01T20:00Z", "2027-01-01T20:01+05:00"),
    condition("__proto__", "eq", "private"),
    condition("toString", "eq", "private"),
    { ...valid, column: "private" },
    null,
    undefined,
  ]) {
    try {
      validateGroup({ match: "any", rules: [valid, branch] }, { fields });
      expect.fail("accepted invalid branch");
    } catch (error) {
      expect(isViewsError(error, "INVALID_INPUT")).toBe(true);
      expect(JSON.stringify(error)).not.toContain("private");
    }
  }
});

test("limits apply to the whole tree and refuse circular or sparse structures", () => {
  const nested = all(valid, all(valid));
  expect(() => validateGroup(nested, { fields, limits: { conditions: 1 } })).toThrow(ViewsError);
  expect(() => validateGroup(nested, { fields, limits: { depth: 0 } })).toThrow(ViewsError);
  const cycle = all();
  cycle.rules.push(cycle);
  expect(() => validateGroup(cycle, { fields })).toThrow(ViewsError);
  const sparse: unknown[] = [];
  sparse.length = 1;
  expect(() => validateGroup({ match: "all", rules: sparse }, { fields })).toThrow(ViewsError);
});

test("unmapped names, missing order and invalid clocks refuse a selection", () => {
  const options = { fields: {}, now: new Date(0), tieBreak: sql`key` };
  expect(compileWhere(all(), options)).toBeUndefined();
  expect(() => compileWhere(all(), { ...options, now: new Date(NaN) })).toThrow(ViewsError);
  expect(() => compileView({ ...query, where: all() }, { ...options, tieBreak: [] })).toThrow(
    ViewsError,
  );
  for (const unsupported of [
    { scope: "toString" },
    { search: "a" },
    { sort: [{ id: "constructor", desc: false }] },
  ]) {
    expect(() => compileView({ ...query, where: all(), ...unsupported }, options)).toThrow(
      ViewsError,
    );
  }
});

test("a malformed field catalog cannot authorize substring matches or bypass a decoder", () => {
  const where = all(condition("tier", "eq", "rem"));
  for (const override of [
    { values: "premium" },
    { operators: "neq" },
    { values: false },
    { disabled: 0 },
    { validateValue: false },
    { type: ["status"] },
  ]) {
    const tier = { type: "status", ...override };
    // @ts-expect-error JavaScript callers can construct malformed field catalogs.
    expect(() => validateGroup(where, { fields: { tier } })).toThrow(ViewsError);
  }
});

test("scope and sort permissions require exact array membership and search requires true", () => {
  // @ts-expect-error A string is not a scope allowlist.
  expect(() => validateQuery({ ...query, scope: "team" }, { fields, scopes: "my-team" })).toThrow(
    ViewsError,
  );
  const sort = [{ id: "id", desc: true }];
  // @ts-expect-error A string is not a sort allowlist.
  expect(() => validateQuery({ ...query, sort }, { fields, sortKeys: "team_id" })).toThrow(
    ViewsError,
  );
  // @ts-expect-error A truthy string cannot enable search.
  expect(() => validateQuery({ ...query, search: "a" }, { fields, allowSearch: "false" })).toThrow(
    ViewsError,
  );
});

test("a rejected value decoder refuses the condition without passing through its error", () => {
  const where = all(condition("tier", "eq", "paid"));
  for (const validateValue of [
    () => {
      throw new Error("private");
    },
    () => Promise.reject(new Error("private")),
  ]) {
    const tier = { type: "status", validateValue } as const;
    // @ts-expect-error A decoder must be synchronous even in a JavaScript host.
    expect(() => validateGroup(where, { fields: { tier } })).toThrow(ViewsError);
  }
});

test("saved layouts must be decoded synchronously before a definition can be used", () => {
  const input = { ...definition, presentation: "board" };
  for (const parsePresentation of [
    async () => "board",
    async () => {
      throw new Error("private");
    },
  ]) {
    expect(() => validateDefinition(input, { fields, parsePresentation })).toThrow(ViewsError);
  }
});
