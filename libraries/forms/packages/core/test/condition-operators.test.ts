import { defineFieldRule, defineForm } from "../src/index.ts";
import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  validateDefinition,
  inspectDefinitionDependencies,
} from "../src/index.ts";
import type { Answers } from "../src/index.ts";

const fields = [
  { type: "text", id: "name", label: "Name" },
  {
    type: "multi_choice",
    id: "tags",
    label: "Tags",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
      { id: "c", label: "C" },
    ],
  },
  { type: "decimal", id: "price", label: "Price", precision: 22, scale: 2 },
  {
    type: "repeat",
    id: "lines",
    label: "Lines",
    maxItems: 10,
    fields: [
      { type: "boolean", id: "active", label: "Active" },
      {
        type: "number",
        id: "qty",
        label: "Quantity",
        visibleWhen: { field: "active", equals: true },
      },
    ],
  },
];
function form(when: unknown) {
  return {
    formatVersion: 2,
    steps: [
      { id: "a", fields, branches: [{ when, to: null }] },
      { id: "b", fields: [{ id: "done", type: "boolean", label: "Done" }] },
    ],
  };
}
function matches(when: unknown, answers: Answers) {
  const result = validateDefinition(form(when));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return evaluateProgress(result.value, answers, undefined, { explain: true }).branchTrace?.[0]
    ?.results[0];
}

it("preserves missing values for text and collection predicates, while empty handles absence", () => {
  for (const rule of [
    { op: "contains", field: "name", value: "國" },
    { op: "starts_with", field: "name", value: "A" },
    { op: "ends_with", field: "name", value: "💡" },
    { op: "size_between", field: "name", min: 3, max: 3 },
    { op: "size_between", field: "tags", min: 2, max: 3 },
    { op: "includes_all", field: "tags", values: ["b", "a"] },
    { op: "includes_any", field: "tags", values: ["b", "c"] },
  ]) {
    expect(matches(rule, { name: "A國💡", tags: ["a", "b"] })).toBe("matched");
    expect(matches(rule, {})).toBe("unresolved");
  }
  expect(matches({ op: "empty", field: "tags" }, { tags: [] })).toBe("matched");
  expect(matches({ op: "empty", field: "name" }, {})).toBe("matched");
  expect(matches({ op: "empty", field: "name" }, { name: " " })).toBe("not_matched");
  expect(
    validateDefinition(form({ op: "includes_any", field: "tags", values: ["bogus"] })).ok,
  ).toBe(false);
});

it("validates inclusive ranges with decimal precision", () => {
  const rule = {
    op: "between",
    field: "price",
    min: "9007199254740993.01",
    max: "9007199254740993.02",
  };
  expect(matches(rule, { price: rule.min })).toBe("matched");
  expect(matches(rule, { price: "9007199254740993.03" })).toBe("not_matched");
  expect(validateDefinition(form({ ...rule, min: rule.max, max: rule.min })).ok).toBe(false);
});

it("evaluates row quantifiers over active answers with explicit empty and unknown semantics", () => {
  const positive = { op: "gt", field: "qty", value: 0 };
  const rule = { op: "some_row", field: "lines", condition: positive };
  const hidden = { id: "a", values: { active: false, qty: 10 } };
  const yes = { id: "b", values: { active: true, qty: 2 } };
  const no = { id: "c", values: { active: true, qty: 0 } };
  expect(matches(rule, { lines: [hidden] })).toBe("unresolved");
  expect(matches(rule, { lines: [hidden, yes] })).toBe("matched");
  expect(matches(rule, { lines: [] })).toBe("not_matched");
  expect(matches({ ...rule, op: "every_row" }, { lines: [] })).toBe("matched");
  expect(matches({ ...rule, op: "every_row" }, { lines: [hidden, no] })).toBe("not_matched");
  expect(matches({ ...rule, op: "no_row" }, { lines: [no] })).toBe("matched");
  const refs = inspectDefinitionDependencies(form(rule));
  expect(refs.ok && refs.value).toContainEqual({
    source: ["steps", "0", "branches", "0", "when", "condition", "field"],
    target: ["steps", "0", "fields", "3", "fields", "1"],
  });
});

it("explains gated checks and optionally blocks unresolved assertions without leaking operands", () => {
  const definition = {
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields,
        checks: [
          {
            id: "gated",
            when: { op: "present", field: "price" },
            assert: { op: "present", field: "name" },
          },
          { id: "legacy", assert: { field: "name", equals: "hidden-literal" } },
          {
            id: "strict",
            fieldId: "name",
            onUnresolved: "fail",
            assert: { op: "starts_with", field: "name", value: "hidden-literal" },
          },
        ],
      },
    ],
  };
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const explained = evaluateProgress(parsed.value, {}, undefined, { explain: true });
  expect(explained.issues).toEqual([{ code: "check_failed", path: ["name"], checkId: "strict" }]);
  expect(explained.checkTrace).toMatchObject([
    { checkId: "gated", result: "skipped" },
    { checkId: "legacy", result: "unresolved", blocking: false },
    {
      checkId: "strict",
      result: "unresolved",
      blocking: true,
      inputs: [{ fieldId: "name", source: "answer" }],
    },
  ]);
  expect(JSON.stringify(explained.checkTrace)).not.toContain("hidden-literal");
  const answered = { price: "1.00", name: "hidden-literal" };
  expect(evaluateProgress(parsed.value, answered)).not.toHaveProperty("checkTrace");
  expect(evaluateProgress(parsed.value, answered, undefined, { explain: true }).complete).toBe(
    true,
  );
});

it("compiles reusable conditional bounds into serializable checks and enforces them after reload", () => {
  const budget = defineFieldRule({ op: "between", min: 1, max: 100 });
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "costs",
        fields: [
          { id: "limit", type: "boolean", label: "Apply budget" },
          { id: "first", type: "number", label: "First" },
          { id: "second", type: "number", label: "Second" },
        ],
        checks: [
          budget("first_limit", "first", {
            when: { field: "limit", equals: true },
            onUnresolved: "fail",
          }),
          budget("second_limit", "second"),
        ],
      },
    ],
  });
  const parsed = validateDefinition(JSON.parse(JSON.stringify(definition)));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  expect(evaluateProgress(parsed.value, { limit: false, first: 1000, second: 5 }).complete).toBe(
    true,
  );
  expect(evaluateProgress(parsed.value, { limit: true, first: 1000, second: 101 }).issues).toEqual([
    { checkId: "first_limit", code: "check_failed", path: ["first"] },
    { checkId: "second_limit", code: "check_failed", path: ["second"] },
  ]);
});
