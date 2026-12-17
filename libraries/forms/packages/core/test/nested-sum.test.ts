import { expect, it } from "vite-plus/test";
import { evaluateFinalResult, evaluateProgress, validateDefinition } from "../src/index.ts";
import type { Answers, FlowDefinition, RepeatField } from "../src/index.ts";

const included = { source: "parent", field: "included", equals: true } as const;
const allocations: RepeatField = {
  id: "allocations",
  label: "Allocations",
  type: "repeat",
  maxItems: 2,
  fields: [
    { id: "units", label: "Units", type: "number", visibleWhen: included },
    {
      id: "amount",
      label: "Amount",
      type: "decimal",
      precision: 22,
      scale: 2,
      visibleWhen: included,
    },
  ],
};
const books: RepeatField = {
  id: "books",
  label: "Books",
  type: "repeat",
  maxItems: 2,
  fields: [
    { id: "open", label: "Open", type: "boolean" },
    {
      id: "legs",
      label: "Legs",
      type: "repeat",
      maxItems: 2,
      visibleWhen: { field: "open", equals: true },
      fields: [{ id: "included", label: "Include", type: "boolean" }, allocations],
    },
  ],
};
const group = ["books", "legs", "allocations"] as const;
const sumUnits = { op: "sum", group, field: "units" } as const;
const totalAmount = {
  id: "totalAmount",
  label: "Total amount",
  type: "calculated_decimal",
  precision: 24,
  scale: 2,
  formula: { op: "sum", group, field: "amount" },
} as const;
const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "quote",
      fields: [
        books,
        totalAmount,
        { id: "totalUnits", label: "Total units", type: "calculated", formula: sumUnits },
      ],
    },
  ],
  privateScores: [{ id: "countedUnits", formula: sumUnits }],
};

it("sums active nested rows for exact decimals, numbers, and private scores", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected the nested sums to validate.");

  const visible = [
    { id: "first", values: { units: 2, amount: "9007199254740993.10" } },
    { id: "second", values: { units: 3, amount: "0.20" } },
  ];
  const hidden = [{ id: "first", values: { units: 99, amount: "99.99" } }];
  const closedBook = {
    id: "closed",
    values: {
      open: false,
      legs: [{ id: "main", values: { included: true, allocations: hidden } }],
    },
  };
  const openBook = {
    id: "open",
    values: {
      open: true,
      legs: [
        { id: "main", values: { included: true, allocations: visible } },
        { id: "omitted", values: { included: false, allocations: hidden } },
      ],
    },
  };
  const answers = { books: [closedBook, openBook] };
  const progress = evaluateProgress(parsed.value, answers);
  expect(progress).toMatchObject({
    complete: true,
    calculations: { totalUnits: 5 },
    decimalCalculations: { totalAmount: "9007199254740993.30" },
  });
  expect(evaluateFinalResult(parsed.value, answers)).toEqual({
    ok: true,
    value: {
      answers: {
        books: [
          { id: "closed", values: { open: false } },
          {
            id: "open",
            values: {
              open: true,
              legs: [
                { id: "main", values: { included: true, allocations: visible } },
                {
                  id: "omitted",
                  values: { included: false, allocations: [{ id: "first", values: {} }] },
                },
              ],
            },
          },
        ],
        totalUnits: 5,
        totalAmount: "9007199254740993.30",
      },
      privateScores: { countedUnits: 5 },
    },
  });
});

it("distinguishes an empty nested collection from a missing group or value", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected the nested sums to validate.");

  const issues = [
    { code: "calculation_incomplete", path: ["totalAmount"] },
    { code: "calculation_incomplete", path: ["totalUnits"] },
  ];
  const draftWithLeg = (values: Answers): Answers => ({
    books: [{ id: "book", values: { open: true, legs: [{ id: "leg", values }] } }],
  });
  expect(evaluateProgress(parsed.value, draftWithLeg({ included: true }))).toMatchObject({
    complete: false,
    issues,
  });
  expect(
    evaluateProgress(
      parsed.value,
      draftWithLeg({ included: true, allocations: [{ id: "first", values: {} }] }),
    ),
  ).toMatchObject({ complete: false, issues });
  expect(
    evaluateProgress(parsed.value, draftWithLeg({ included: true, allocations: [] })),
  ).toMatchObject({
    complete: true,
    calculations: { totalUnits: 0 },
    decimalCalculations: { totalAmount: "0.00" },
  });
});

it("rejects forward, invalid, and wrong-type nested sums at definition validation", () => {
  for (const fields of [
    [totalAmount, books],
    [books, { ...totalAmount, formula: { op: "sum", group: [], field: "amount" } }],
    [books, { ...totalAmount, formula: { op: "sum", group: ["books", "open"], field: "amount" } }],
    [books, { ...totalAmount, formula: { ...totalAmount.formula, field: "units" } }],
    [books, { ...totalAmount, formula: { ...totalAmount.formula, group: [...group, "extra"] } }],
  ]) {
    expect(validateDefinition({ formatVersion: 2, steps: [{ id: "quote", fields }] }).ok).toBe(
      false,
    );
  }
});
