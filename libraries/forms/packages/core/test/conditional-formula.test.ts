import { expect, it } from "vite-plus/test";
import {
  evaluateFinalResult,
  evaluateProgress,
  requiresServerContext,
  validateDefinition,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const definition = {
  formatVersion: 2,
  context: [{ id: "preferQuotedRate", type: "boolean", label: "Use quote" }],
  steps: [
    {
      id: "pricing",
      fields: [
        { id: "accepted", type: "boolean", label: "Accepted" },
        { id: "quoted", type: "decimal", label: "Quoted amount", precision: 24, scale: 2 },
        {
          id: "units",
          type: "calculated",
          label: "Units",
          formula: {
            op: "if",
            when: { field: "accepted", equals: true },
            value: { op: "value", value: 2 },
            otherwise: {
              op: "multiply",
              left: { op: "value", value: Number.MAX_VALUE },
              right: { op: "value", value: 2 },
            },
          },
        },
        {
          id: "amount",
          type: "calculated_decimal",
          label: "Amount",
          precision: 24,
          scale: 2,
          formula: {
            op: "if",
            when: {
              op: "all",
              conditions: [
                { source: "context", field: "preferQuotedRate", equals: true },
                { op: "gte", field: "quoted", value: "9007199254740993.10" },
              ],
            },
            value: { op: "field", field: "quoted" },
            otherwise: {
              op: "divide",
              left: { op: "value", value: "1" },
              right: { op: "value", value: "0" },
              scale: 2,
              rounding: "half_even",
            },
          },
        },
      ],
    },
  ],
  privateScores: [
    {
      id: "acceptedScore",
      formula: {
        op: "if",
        when: { field: "accepted", equals: true },
        value: { op: "value", value: 10 },
        otherwise: { op: "value", value: 0 },
      },
    },
  ],
} as const satisfies FlowDefinition;

function checkedDefinition() {
  const result = validateDefinition(definition);
  if (!result.ok) throw new Error("Expected conditional formulas to validate.");
  return result.value;
}

it("evaluates just the selected formula in numeric, exact decimal, and private calculations", () => {
  const parsed = checkedDefinition();
  const result = evaluateFinalResult(
    parsed,
    { accepted: true, quoted: "9007199254740993.10" },
    undefined,
    { context: { preferQuotedRate: true } },
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      answers: { units: 2, amount: "9007199254740993.10" },
      privateScores: { acceptedScore: 10 },
    },
  });
  expect(requiresServerContext(parsed)).toBe(true);
});

it("leaves undecided predicates incomplete and reports errors in the selected branch", () => {
  const parsed = checkedDefinition();
  expect(evaluateProgress(parsed, { quoted: "9007199254740993.10" }).issues).toMatchObject([
    { path: ["units"], code: "calculation_incomplete" },
    { path: ["amount"], code: "calculation_incomplete" },
  ]);
  expect(
    evaluateProgress(parsed, { accepted: false, quoted: "9007199254740993.09" }, undefined, {
      context: { preferQuotedRate: true },
    }).issues,
  ).toMatchObject([
    { path: ["units"], code: "calculation_out_of_range" },
    { path: ["amount"], code: "calculation_out_of_range" },
  ]);
});

it("validates predicate scope and both branches before accepting a definition", () => {
  const { fields } = definition.steps[0];
  for (const formula of [
    { ...fields[2].formula, when: { field: "units", equals: 2 } },
    { ...fields[2].formula, otherwise: { op: "field", field: "amount" } },
  ]) {
    expect(
      validateDefinition({
        ...definition,
        steps: [
          { id: "pricing", fields: [fields[0], fields[1], { ...fields[2], formula }, fields[3]] },
        ],
      }).ok,
    ).toBe(false);
  }
});
