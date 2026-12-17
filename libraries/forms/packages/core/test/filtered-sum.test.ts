import { expect, it } from "vite-plus/test";
import {
  evaluateFinalResult,
  evaluateProgress,
  requiresServerContext,
  validateDefinition,
} from "../src/index.ts";
import type { Answers, Condition, FlowDefinition, RepeatSum } from "../src/index.ts";

const allocations = {
  id: "allocations",
  type: "repeat",
  label: "Allocations",
  maxItems: 3,
  fields: [
    { id: "included", type: "boolean", label: "Include in total" },
    { id: "units", type: "number", label: "Units" },
    { id: "notional", type: "decimal", label: "Notional", precision: 22, scale: 2 },
  ],
} as const;

const legs = {
  id: "legs",
  type: "repeat",
  label: "Legs",
  maxItems: 3,
  fields: [{ id: "enabled", type: "boolean", label: "Active leg" }, allocations],
} as const;

const where = {
  op: "all",
  conditions: [
    { field: "included", equals: true },
    { source: "parent", field: "enabled", equals: true },
    { source: "form", field: "quote", equals: true },
    { source: "context", field: "permitted", equals: true },
  ],
} as const satisfies Condition;

const selectedUnits = {
  op: "sum",
  group: ["legs", "allocations"],
  field: "units",
  where,
} as const satisfies RepeatSum;
const selectedNotional = {
  id: "selectedNotional",
  type: "calculated_decimal",
  label: "Selected notional",
  precision: 24,
  scale: 2,
  formula: { ...selectedUnits, field: "notional" },
} as const;
const definition = {
  formatVersion: 2,
  context: [{ id: "permitted", type: "boolean", label: "Approved portfolio" }],
  steps: [
    {
      id: "intake",
      fields: [
        { id: "quote", type: "boolean", label: "In quote" },
        legs,
        {
          id: "selectedUnits",
          type: "calculated",
          label: "Selected units",
          formula: selectedUnits,
        },
        selectedNotional,
      ],
    },
  ],
  privateScores: [{ id: "unitsScore", formula: selectedUnits }],
} as const satisfies FlowDefinition;

const entered = {
  quote: true,
  legs: [
    {
      id: "first",
      values: {
        enabled: true,
        allocations: [
          { id: "included", values: { included: true, units: 2, notional: "9007199254740993.10" } },
          { id: "excluded", values: { included: false } },
        ],
      },
    },
    {
      id: "second",
      values: {
        enabled: false,
        allocations: [{ id: "out", values: { included: true, units: 99, notional: "20.50" } }],
      },
    },
  ],
} as const satisfies Answers;

function parsedDefinition() {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected filtered sums to validate.");
  return parsed.value;
}

it("filters nested numbers, exact decimals and private scores against active row, parent, form and context values", () => {
  const parsed = parsedDefinition();
  const included = evaluateFinalResult(parsed, entered, undefined, {
    context: { permitted: true },
  });
  expect(included).toMatchObject({
    ok: true,
    value: {
      answers: { ...entered, selectedUnits: 2, selectedNotional: "9007199254740993.10" },
      privateScores: { unitsScore: 2 },
    },
  });

  const excluded = evaluateFinalResult(parsed, entered, undefined, {
    context: { permitted: false },
  });
  expect(excluded).toMatchObject({
    ok: true,
    value: {
      answers: { selectedUnits: 0, selectedNotional: "0.00" },
      privateScores: { unitsScore: 0 },
    },
  });
  expect(requiresServerContext(parsed)).toBe(true);
});

it("leaves a sum incomplete when a row cannot yet be classified or a matching value is missing", () => {
  const parsed = parsedDefinition();
  const options = { context: { permitted: true } };
  for (const unresolved of [{ units: 10, notional: "20.00" }, { included: true }]) {
    const answers = {
      quote: true,
      legs: [
        { id: "leg", values: { enabled: true, allocations: [{ id: "row", values: unresolved }] } },
      ],
    };
    expect(evaluateProgress(parsed, answers, undefined, options)).toMatchObject({
      complete: false,
      issues: [
        { code: "calculation_incomplete", path: ["selectedUnits"] },
        { code: "calculation_incomplete", path: ["selectedNotional"] },
      ],
    });
  }
});

it("rejects references outside the leaf, immediate parent, prior form fields, or declared context", () => {
  for (const invalid of [
    { field: "enabled", equals: true },
    { source: "parent", field: "included", equals: true },
    { source: "form", field: "selectedNotional", equals: true },
    { source: "context", field: "undeclared", equals: true },
  ]) {
    const input = {
      ...definition,
      steps: [
        {
          id: "intake",
          fields: [
            ...definition.steps[0].fields.slice(0, 2),
            { ...selectedNotional, formula: { ...selectedNotional.formula, where: invalid } },
          ],
        },
      ],
    };
    expect(validateDefinition(input).ok).toBe(false);
  }
});

it("treats an explicit presence test as a false filter when an optional selector is missing", () => {
  const input = {
    ...definition,
    steps: [
      {
        id: "intake",
        fields: [
          ...definition.steps[0].fields.slice(0, 2),
          {
            ...selectedNotional,
            formula: {
              ...selectedNotional.formula,
              where: {
                op: "all",
                conditions: [
                  { op: "present", field: "included" },
                  { field: "included", equals: true },
                ],
              },
            },
          },
        ],
      },
    ],
    privateScores: [],
  };
  const parsed = validateDefinition(input);
  if (!parsed.ok) throw new Error("Expected a valid presence filter.");

  const missingSelector = {
    quote: true,
    legs: [{ id: "leg", values: { enabled: true, allocations: [{ id: "row", values: {} }] } }],
  };
  expect(evaluateFinalResult(parsed.value, missingSelector)).toMatchObject({
    ok: true,
    value: { answers: { selectedNotional: "0.00" } },
  });
});
