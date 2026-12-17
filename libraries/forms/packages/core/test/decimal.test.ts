import { expect, it } from "vite-plus/test";
import { evaluateProgress, validateAnswers, validateDefinition } from "../src/index.ts";
import type {
  DecimalFormula,
  DecimalRounding,
  FlatDefinition,
  FlowDefinition,
} from "../src/index.ts";

const decimals: FlatDefinition = {
  formatVersion: 1,
  fields: [{ type: "decimal", id: "rate", label: "Rate", precision: 20, scale: 4, required: true }],
};

it("normalizes exact decimal strings and rejects lossy or malformed input", () => {
  expect(validateDefinition(decimals).ok).toBe(true);
  expect(validateAnswers(decimals, { rate: "9007199254740993.01" }, true)).toEqual({
    ok: true,
    value: { rate: "9007199254740993.0100" },
  });
  expect(validateAnswers(decimals, { rate: "-0.0" }, true)).toEqual({
    ok: true,
    value: { rate: "0.0000" },
  });

  for (const rate of [0.01, "1e4", "001.5", "1\n", "0.00001", "12345678901234567"]) {
    expect(validateAnswers(decimals, { rate }, false)).toEqual({
      ok: false,
      issues: [{ code: "invalid_decimal", path: ["rate"] }],
    });
  }
});

it("routes on exact decimal comparisons and canonical equality", () => {
  const flow: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: decimals.fields,
        branches: [
          { when: { op: "gt", field: "rate", value: "9007199254740993.0000" }, to: null },
          { when: { field: "rate", equals: "-1.2" }, to: null },
        ],
      },
      { id: "review", fields: [{ id: "comment", type: "text", label: "Comment", required: true }] },
    ],
  };

  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected the decimal definition to validate.");

  expect(evaluateProgress(parsed.value, { rate: "9007199254740993.0001" }).complete).toBe(true);
  expect(evaluateProgress(parsed.value, { rate: "9007199254740992.9999" }).complete).toBe(false);
  expect(evaluateProgress(parsed.value, { rate: "-1.200" }).complete).toBe(true);
  expect(evaluateProgress(parsed.value, { rate: "0.00001" }).complete).toBe(false);
  expect(validateAnswers(parsed.value, { rate: "9007199254740993.0001" }, true)).toEqual({
    ok: true,
    value: { rate: "9007199254740993.0001" },
  });

  const start = flow.steps[0];
  if (!start) throw new Error("Missing test step.");
  const wrongOperand = { when: { op: "gt", field: "rate", value: 1.2 }, to: null };
  expect(validateDefinition({ ...flow, steps: [{ ...start, branches: [wrongOperand] }] }).ok).toBe(
    false,
  );
});

it("agrees on authored and parsed decimal equality without changing text equality", () => {
  for (const when of [
    { field: "rate", equals: "1.2" },
    { op: "in", field: "rate", values: ["1.2"] },
  ] as const) {
    for (const fields of [
      [{ id: "rate", label: "Rate", type: "decimal", precision: 8, scale: 2 }],
      [{ id: "rate", label: "Rate", type: "text" }],
    ] as const) {
      const flow: FlowDefinition = {
        formatVersion: 2,
        steps: [
          { id: "start", fields, branches: [{ when, to: null }] },
          { id: "review", fields: [{ id: "note", label: "Note", type: "text", required: true }] },
        ],
      };
      const parsed = validateDefinition(flow);
      if (!parsed.ok) throw new Error("Expected the test definition to validate.");

      const expected = fields[0].type === "decimal";
      const answers = { rate: "1.20" };
      for (const definition of [flow, parsed.value]) {
        expect(evaluateProgress(definition, answers).complete).toBe(expected);
        expect(validateAnswers(definition, answers, true).ok).toBe(expected);
      }
    }
  }
});

it("calculates with exact intermediates and rejects results that would require rounding", () => {
  const flow: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: [
          { type: "decimal", id: "input", label: "Input", precision: 10, scale: 3 },
          {
            type: "calculated_decimal",
            id: "total",
            label: "Total",
            precision: 10,
            scale: 2,
            formula: {
              op: "add",
              left: { op: "field", field: "input" },
              right: { op: "value", value: "0.2" },
            },
          },
        ],
        branches: [{ when: { field: "total", equals: "0.3" }, to: null }],
      },
      {
        id: "review",
        fields: [{ id: "reviewer", type: "text", label: "Reviewer", required: true }],
      },
    ],
  };

  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected the calculated decimal to validate.");
  expect(validateAnswers(parsed.value, { input: "0.1" }, true)).toEqual({
    ok: true,
    value: { input: "0.100", total: "0.30" },
  });
  expect(evaluateProgress(parsed.value, { input: "0.1" }).decimalCalculations).toEqual({
    total: "0.30",
  });
  expect(validateAnswers(parsed.value, { input: "0.101", reviewer: "Alex" }, true)).toEqual({
    ok: false,
    issues: [{ code: "calculation_out_of_range", path: ["total"] }],
  });
  expect(validateAnswers(parsed.value, { input: "0.1", total: "0.30" }, false)).toEqual({
    ok: false,
    issues: [{ code: "read_only", path: ["total"] }],
  });
});

it("sums repeated decimal legs and combines different scales", () => {
  const flow: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "legs",
        fields: [
          {
            id: "positions",
            label: "Positions",
            type: "repeat",
            maxItems: 3,
            fields: [
              { id: "quantity", label: "Quantity", type: "decimal", precision: 20, scale: 4 },
            ],
          },
          {
            id: "result",
            label: "Result",
            type: "calculated_decimal",
            precision: 20,
            scale: 4,
            formula: {
              op: "subtract",
              left: {
                op: "multiply",
                left: { op: "sum", group: "positions", field: "quantity" },
                right: { op: "value", value: "2.0" },
              },
              right: { op: "value", value: "1.00" },
            },
          },
        ],
        branches: [{ when: { op: "present", field: "result" }, to: null }],
      },
      { id: "review", fields: [{ id: "note", type: "text", label: "Note" }] },
    ],
  };
  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected the repeated decimal field to validate.");

  const positions = [
    { id: "first", values: { quantity: "9007199254740993.1" } },
    { id: "second", values: { quantity: "-9007199254740993" } },
  ];
  expect(validateAnswers(parsed.value, { positions }, true)).toMatchObject({
    ok: true,
    value: { result: "-0.8000" },
  });
  expect(
    validateAnswers(parsed.value, { positions: [{ id: "missing", values: {} }] }, true),
  ).toMatchObject({ ok: false, issues: [{ code: "calculation_incomplete", path: ["result"] }] });

  const overPrecision = { positions: [{ id: "invalid", values: { quantity: "1.23455" } }] };
  const preview = evaluateProgress(parsed.value, overPrecision);
  expect(preview).not.toHaveProperty("decimalCalculations");
  expect(preview.steps.map((step) => step.id)).toEqual(["legs", "review"]);
  expect(validateAnswers(parsed.value, overPrecision, true)).toEqual({
    ok: false,
    issues: [{ code: "invalid_decimal", path: ["positions", "invalid", "quantity"] }],
  });
});

it("uses an exact decimal fallback for missing input without rounding a supplied answer", () => {
  const flow: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: [
          { id: "value", type: "decimal", label: "Value", precision: 10, scale: 3 },
          {
            id: "total",
            type: "calculated_decimal",
            label: "Total",
            precision: 10,
            scale: 2,
            formula: {
              op: "fallback",
              value: { op: "field", field: "value" },
              otherwise: { op: "value", value: "2.5" },
            },
          },
          {
            id: "dependent",
            label: "Dependent",
            type: "calculated_decimal",
            precision: 10,
            scale: 2,
            formula: {
              op: "fallback",
              value: { op: "field", field: "total" },
              otherwise: { op: "value", value: "9.50" },
            },
          },
        ],
      },
    ],
  };
  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected a valid decimal fallback formula.");

  expect(validateAnswers(parsed.value, {}, true)).toEqual({
    ok: true,
    value: { total: "2.50", dependent: "2.50" },
  });
  expect(validateAnswers(parsed.value, { value: "0" }, true)).toEqual({
    ok: true,
    value: { value: "0.000", total: "0.00", dependent: "0.00" },
  });
  expect(validateAnswers(parsed.value, { value: "1.001" }, true)).toEqual({
    ok: false,
    issues: [
      { code: "calculation_out_of_range", path: ["total"] },
      { code: "calculation_out_of_range", path: ["dependent"] },
    ],
  });
  expect(evaluateProgress(parsed.value, { value: "1.001" })).not.toHaveProperty(
    "decimalCalculations",
  );
});

function decimalFormulaForm(formula: DecimalFormula): FlowDefinition {
  return {
    formatVersion: 2,
    steps: [
      {
        id: "calculation",
        fields: [
          {
            type: "calculated_decimal",
            id: "result",
            label: "Result",
            precision: 22,
            scale: 2,
            formula,
          },
        ],
      },
    ],
  };
}

const divideCases: [string, string, DecimalRounding, string][] = [
  ["1", "8", "half_even", "0.12"],
  ["3", "8", "half_even", "0.38"],
  ["-1", "8", "half_even", "-0.12"],
  ["3", "-8", "half_even", "-0.38"],
  ["-1", "8", "half_up", "-0.13"],
  ["-1", "3", "floor", "-0.34"],
  ["-1", "3", "ceiling", "-0.33"],
  ["1", "3", "floor", "0.33"],
  ["1", "3", "ceiling", "0.34"],
  ["-1", "3", "toward_zero", "-0.33"],
  ["9007199254740993.01", "0.01", "exact", "900719925474099301.00"],
  ["0.002", "0.010", "exact", "0.20"],
  ["-0.001", "1", "half_even", "0.00"],
];

it.each(divideCases)("divides %s by %s with %s rounding", (left, right, rounding, expected) => {
  const checked = validateDefinition(
    decimalFormulaForm({
      op: "divide",
      left: { op: "value", value: left },
      right: { op: "value", value: right },
      scale: 2,
      rounding,
    }),
  );
  if (!checked.ok) throw new Error("Expected a publishable decimal formula.");

  expect(evaluateProgress(checked.value, {}).decimalCalculations).toEqual({ result: expected });
  expect(validateAnswers(checked.value, {}, true)).toEqual({
    ok: true,
    value: { result: expected },
  });
});

it("rounds explicitly at the requested node scale", () => {
  const form = decimalFormulaForm({
    op: "round",
    value: { op: "value", value: "1.55" },
    scale: 1,
    rounding: "half_even",
  });
  expect(validateDefinition(form).ok).toBe(true);
  expect(validateAnswers(form, {}, true)).toEqual({ ok: true, value: { result: "1.60" } });
});

it.each(["0", "3"])("reports exact division by %s as out of range", (right) => {
  const form = decimalFormulaForm({
    op: "fallback",
    value: {
      op: "divide",
      left: { op: "value", value: "1" },
      right: { op: "value", value: right },
      scale: 2,
      rounding: "exact",
    },
    otherwise: { op: "value", value: "0" },
  });
  const issues = [{ code: "calculation_out_of_range", path: ["result"] }];
  expect(evaluateProgress(form, {}).issues).toEqual(issues);
  expect(validateAnswers(form, {}, true)).toEqual({ ok: false, issues });
});

it("rejects invalid rounding configuration at publication", () => {
  const form = decimalFormulaForm({
    op: "round",
    value: { op: "value", value: "1.55" },
    scale: 39,
    rounding: "half_even",
  });
  expect(validateDefinition(form).ok).toBe(false);
});
