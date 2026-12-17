import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  validateAnswers,
  validateDefinition,
  evaluateFinalResult,
  inspectDefinitionDependencies,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const money = { type: "decimal", precision: 22, scale: 2 } as const;
const subtotal = {
  id: "subtotal",
  label: "Subtotal",
  type: "calculated_decimal",
  precision: 24,
  scale: 2,
  formula: {
    op: "multiply",
    left: { op: "field", field: "price" },
    right: { op: "field", field: "qty" },
  },
} as const;
const lines = {
  type: "repeat",
  id: "lines",
  label: "Lines",
  maxItems: 10,
  fields: [
    { id: "price", label: "Price", ...money },
    { id: "qty", label: "Quantity", type: "decimal", precision: 3, scale: 0 },
    subtotal,
    {
      id: "discount",
      label: "Discount",
      type: "number",
      visibleWhen: { op: "gt", field: "subtotal", value: "100.00" },
    },
  ],
} as const;
const invoice: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "invoice",
      fields: [
        lines,
        {
          ...subtotal,
          id: "total",
          label: "Total",
          formula: { op: "sum", group: "lines", field: "subtotal" },
        },
      ],
    },
  ],
};

it("uses exact row decimals for visibility and totals without persisting draft calculations", () => {
  const result = validateDefinition(invoice);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  const answers = {
    lines: [
      { id: "large", values: { price: "9007199254740993.11", qty: "2", discount: 3 } },
      { id: "small", values: { price: "0.20", qty: "3", discount: 5 } },
    ],
  };
  expect(validateAnswers(result.value, answers, false)).toEqual({ ok: true, value: answers });
  const progress = evaluateProgress(result.value, answers);
  expect(progress).toMatchObject({
    complete: true,
    decimalCalculations: { total: "18014398509481986.82" },
    steps: [
      {
        repeatItems: [
          { path: ["lines", "large"], decimalCalculations: { subtotal: "18014398509481986.22" } },
          { path: ["lines", "small"], decimalCalculations: { subtotal: "0.60" } },
        ],
      },
    ],
  });
  const final = evaluateFinalResult(result.value, answers);
  expect(final).toMatchObject({
    ok: true,
    value: {
      answers: {
        total: "18014398509481986.82",
        lines: [
          { id: "large", values: { subtotal: "18014398509481986.22", discount: 3 } },
          { id: "small", values: { subtotal: "0.60" } },
        ],
      },
    },
  });
  if (!final.ok) throw new Error();
  expect(final.value.answers.lines).not.toHaveProperty("1.values.discount");
  expect(
    evaluateProgress(result.value, final.value.answers, undefined, { source: "finalized" }),
  ).toEqual(progress);
});

it("rejects submitted calculations and points missing operands to the row", () => {
  expect(
    validateAnswers(invoice, { lines: [{ id: "r", values: { subtotal: "0.00" } }] }, false),
  ).toEqual({
    ok: false,
    issues: [{ code: "read_only", path: ["lines", "r", "subtotal"] }],
  });
  expect(
    evaluateProgress(invoice, { lines: [{ id: "r", values: { price: "10.00" } }] }).issues,
  ).toContainEqual({ code: "calculation_incomplete", path: ["lines", "r", "subtotal"] });
});

it("resolves earlier fields within the row and rejects forward references", () => {
  const dependencies = inspectDefinitionDependencies(invoice);
  expect(dependencies.ok && dependencies.value).toContainEqual({
    source: ["steps", "0", "fields", "0", "fields", "2", "formula", "left", "field"],
    target: ["steps", "0", "fields", "0", "fields", "0"],
  });
  expect(
    validateDefinition({
      formatVersion: 2,
      steps: [{ id: "a", fields: [{ ...lines, fields: [subtotal, ...lines.fields.slice(0, 2)] }] }],
    }).ok,
  ).toBe(false);
});

it("aggregates active derived numbers and counts distinct categories", () => {
  const group = "sales";
  const fields = [
    { id: "cost", type: "number", label: "Cost" },
    { id: "category", type: "text", label: "Category" },
    {
      id: "net",
      type: "calculated",
      label: "Net",
      formula: { op: "abs", value: { op: "field", field: "cost" } },
    },
  ];
  const stats = ["min", "max", "average", "distinct_count"].map((op) => ({
    id: op,
    label: op,
    type: "calculated",
    formula: { op, group, field: op === "distinct_count" ? "category" : "net" },
  }));
  const parsed = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          { type: "repeat", id: group, label: group, maxItems: 10, fields },
          ...stats,
          {
            type: "calculated",
            id: "ratio",
            label: "Ratio",
            formula: {
              op: "round",
              value: {
                op: "divide",
                left: { op: "field", field: "max" },
                right: { op: "field", field: "min" },
              },
            },
          },
          {
            type: "calculated",
            id: "remainder",
            label: "Remainder",
            formula: {
              op: "modulo",
              left: { op: "field", field: "max" },
              right: { op: "field", field: "min" },
            },
          },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const answers = {
    sales: [
      { id: "a", values: { cost: -2, category: "a" } },
      { id: "b", values: { cost: 5, category: "a" } },
    ],
  };
  expect(evaluateProgress(parsed.value, answers)).toMatchObject({
    complete: true,
    calculations: { min: 2, max: 5, average: 3.5, distinct_count: 1, ratio: 3, remainder: 1 },
  });
  expect(evaluateProgress(parsed.value, { sales: [] }).issues).toContainEqual({
    code: "calculation_incomplete",
    path: ["min"],
  });
  expect(
    evaluateProgress(parsed.value, { sales: [{ id: "a", values: { cost: 0, category: "a" } }] })
      .issues,
  ).toContainEqual({ code: "calculation_out_of_range", path: ["ratio"] });
});

it("uses calendar days, Unicode code points and lazy, ordered alternatives for both engines", () => {
  const when = { op: "present", field: "note" };
  const choose = (value: unknown, otherwise: unknown) => ({
    op: "switch",
    cases: [{ when, value }],
    otherwise,
  });
  const zeroDivision = {
    op: "divide",
    left: { op: "value", value: 1 },
    right: { op: "value", value: 0 },
  };
  const parsed = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          { id: "note", type: "text", label: "Note" },
          { id: "from", type: "date", label: "From" },
          { id: "to", type: "date", label: "To" },
          { id: "price", type: "decimal", label: "Price", precision: 5, scale: 2 },
          {
            id: "days",
            type: "calculated",
            label: "Days",
            formula: { op: "days_between", start: "from", end: "to" },
          },
          {
            id: "length",
            type: "calculated",
            label: "Length",
            formula: choose({ op: "text_length", field: "note" }, zeroDivision),
          },
          {
            id: "fee",
            type: "calculated_decimal",
            label: "Fee",
            precision: 5,
            scale: 2,
            formula: choose(
              {
                op: "coalesce",
                values: [
                  { op: "field", field: "price" },
                  { op: "value", value: "1.23" },
                ],
              },
              { op: "value", value: "4.56" },
            ),
          },
          {
            id: "fallback",
            type: "calculated",
            label: "Fallback",
            formula: {
              op: "coalesce",
              values: [
                { op: "text_length", field: "note" },
                { op: "value", value: 7 },
              ],
            },
          },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const dates = { from: "2024-02-28", to: "2024-03-01" };
  expect(evaluateProgress(parsed.value, { ...dates, note: "🌍a" })).toMatchObject({
    complete: true,
    calculations: { days: 2, length: 2, fallback: 2 },
    decimalCalculations: { fee: "1.23" },
  });
  expect(evaluateProgress(parsed.value, dates)).toMatchObject({
    complete: false,
    calculations: { fallback: 7 },
    decimalCalculations: { fee: "4.56" },
    issues: [{ code: "calculation_out_of_range", path: ["length"] }],
  });
});

it("computes decimal statistics and remainder without converting to binary floating point", () => {
  const stats = ["min", "max", "average"].map((op) => ({
    ...subtotal,
    id: op,
    formula: { op, group: "lines", field: "subtotal" },
  }));
  const parsed = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "a",
        fields: [
          lines,
          ...stats,
          {
            ...subtotal,
            id: "change",
            formula: {
              op: "abs",
              value: {
                op: "modulo",
                left: { op: "field", field: "min" },
                right: { op: "value", value: "1" },
              },
            },
          },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const entries = [
    { id: "one", values: { price: "-9007199254740993.10", qty: "1" } },
    { id: "two", values: { price: "0.10", qty: "1" } },
  ];
  expect(evaluateProgress(parsed.value, { lines: entries })).toMatchObject({
    complete: true,
    decimalCalculations: {
      min: "-9007199254740993.10",
      max: "0.10",
      average: "-4503599627370496.50",
      change: "0.10",
    },
  });
  const linesWithThird = [...entries, { id: "three", values: { price: "0.01", qty: "1" } }];
  expect(evaluateProgress(parsed.value, { lines: linesWithThird }).issues).toContainEqual({
    code: "calculation_out_of_range",
    path: ["average"],
  });
});
