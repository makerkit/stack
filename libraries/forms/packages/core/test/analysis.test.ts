import { expect, it } from "vite-plus/test";
import { analyzeDefinition, createFormsLimits } from "../src/index.ts";

function rows(count: number) {
  const fields = Array.from({ length: count }, (_, index) => ({
    id: "field" + index,
    label: "Answer",
    type: "text",
  }));
  return {
    formatVersion: 2,
    steps: [
      {
        id: "entry",
        fields: [{ id: "items", label: "Items", type: "repeat", maxItems: 50, fields }],
      },
    ],
  };
}

it("reports the precise expanded capacity violation even when parsing stops early", () => {
  expect(analyzeDefinition(rows(10))).toMatchObject({
    valid: true,
    metrics: { answerSlots: 500, repeatDepth: 1, fields: 1, fieldDefinitions: 11 },
    warnings: [{ code: "text_capacity_exceeds_body" }],
  });
  expect(analyzeDefinition(rows(11))).toMatchObject({
    valid: false,
    metrics: null,
    violations: [
      {
        resource: "answerSlots",
        required: 550,
        limit: 500,
        path: ["steps", "0", "fields", "0", "fields", "10"],
      },
    ],
  });
});

it("distinguishes local budgets from invalid syntax and rejects unsafe overrides", () => {
  expect(analyzeDefinition(rows(10), { limits: { answerSlots: 499 } })).toMatchObject({
    valid: false,
    issues: [],
    violations: [{ resource: "answerSlots", required: 500, limit: 499 }],
  });
  expect(() => createFormsLimits({ answerSlots: 501 })).toThrow(TypeError);
  expect(() => createFormsLimits({ steps: 1.5 })).toThrow(TypeError);
  expect(() => createFormsLimits({ unknown: 1 } as never)).toThrow(TypeError);
  const group = { type: "repeat", maxItems: 1, fields: [] as unknown[] };
  group.fields.push(group);
  expect(
    analyzeDefinition({ formatVersion: 2, steps: [{ id: "a", fields: [group] }] }).violations,
  ).toMatchObject([{ resource: "repeatDepth", required: 4, limit: 3 }]);
});

it("counts expression trees and identifies unused outcomes without disclosing literals", () => {
  const result = analyzeDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          { id: "x", type: "number", label: "X" },
          { id: "y", type: "calculated", label: "Y", formula: { op: "field", field: "x" } },
          {
            id: "z",
            type: "calculated",
            label: "Z",
            formula: {
              op: "add",
              left: { op: "field", field: "y" },
              right: { op: "value", value: 712345 },
            },
          },
        ],
        branches: [{ when: { op: "present", field: "z" }, to: { outcome: "yes" } }],
      },
    ],
    outcomes: [
      { id: "yes", label: "Yes" },
      { id: "unused", label: "Unused" },
      { id: "no", label: "No" },
    ],
    defaultOutcome: "no",
  });
  expect(result).toMatchObject({
    valid: true,
    metrics: { answerSlots: 1, formulaNodes: 4, conditionNodes: 1, fieldDependencyDepth: 2 },
    warnings: [{ code: "unused_outcome", path: ["outcomes", "1"] }],
  });
  expect(JSON.stringify(result)).not.toContain("712345");
});

it("only treats complementary presence checks as exhaustive when inputs can be missing", () => {
  const first = { id: "a", fields: [{ id: "name", type: "text", label: "Name" }] };
  const second = { id: "b", fields: [{ id: "age", type: "number", label: "Age" }] };
  function branch(when: unknown) {
    return analyzeDefinition(
      {
        formatVersion: 2,
        steps: [
          {
            ...first,
            branches: [
              { when, to: null },
              { when: { op: "not", condition: when }, to: null },
            ],
          },
          second,
        ],
      },
      { limits: { conditionNodes: 1 } },
    );
  }
  expect(branch({ op: "present", field: "name" })).toMatchObject({
    warnings: [{ code: "unreachable_step", path: ["steps", "1"] }],
    violations: [{ resource: "conditionNodes", required: 2, limit: 1 }],
  });
  expect(branch({ field: "name", equals: "John" }).warnings).toEqual([]);
});

it("counts options in context without charging for additional answer slots", () => {
  const form = {
    formatVersion: 2,
    context: [
      {
        type: "choice",
        id: "origin",
        label: "Origin",
        options: ["a", "b", "c"].map((id) => ({ id, label: id })),
      },
    ],
    steps: [{ id: "s", fields: [{ type: "text", id: "name", label: "Name" }] }],
  };
  expect(analyzeDefinition(form)).toMatchObject({ valid: true, metrics: { answerSlots: 1 } });
  expect(analyzeDefinition(form, { limits: { choiceOptions: 2 } })).toMatchObject({
    valid: false,
    violations: [{ resource: "choiceOptions", path: ["context", "0", "options"] }],
  });
});
