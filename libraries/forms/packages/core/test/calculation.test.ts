import { expect, it } from "vite-plus/test";
import { evaluateProgress, validateAnswers, validateDefinition } from "../src/index.ts";
import type { FlowDefinition, Formula } from "../src/index.ts";

const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "registration",
      fields: [
        {
          id: "guests",
          label: "Guests",
          type: "repeat",
          maxItems: 5,
          fields: [{ id: "guestsAtTable", label: "Guests at table", type: "number" }],
        },
        {
          id: "total",
          label: "Total guests",
          type: "calculated",
          formula: { op: "sum", group: "guests", field: "guestsAtTable" },
        },
        {
          id: "chairs",
          label: "Chairs including staff",
          type: "calculated",
          formula: {
            op: "add",
            left: { op: "field", field: "total" },
            right: { op: "value", value: 2 },
          },
        },
      ],
      branches: [{ when: { field: "total", equals: 0 }, to: null }],
    },
    {
      id: "contact",
      fields: [{ id: "name", label: "Name", type: "text", required: true }],
    },
  ],
};

it("uses an authoritative sum for routing and stores chained calculations only on finalization", () => {
  expect(validateDefinition(definition).ok).toBe(true);
  const answers = { guests: [] };

  expect(validateAnswers(definition, answers, false)).toEqual({ ok: true, value: answers });
  expect(evaluateProgress(definition, { ...answers, total: 99 })).toMatchObject({
    complete: false,
    issues: [{ code: "read_only", path: ["total"] }],
    calculations: { total: 0, chairs: 2 },
  });
  expect(
    evaluateProgress(definition, { ...answers, total: 0, chairs: 2 }, undefined, {
      source: "finalized",
    }),
  ).toEqual({
    complete: true,
    steps: [
      {
        id: "registration",
        fieldIds: ["guests", "total", "chairs"],
        requiredFieldIds: [],
        complete: true,
      },
    ],
    calculations: { total: 0, chairs: 2 },
  });
  expect(validateAnswers(definition, answers, true)).toEqual({
    ok: true,
    value: { guests: [], total: 0, chairs: 2 },
  });
});

it("rejects writes to calculated fields and reports active calculations that cannot finish", () => {
  expect(validateAnswers(definition, { guests: [], total: 5 }, false)).toEqual({
    ok: false,
    issues: [{ code: "read_only", path: ["total"] }],
  });

  const answers = { guests: [{ id: "table-1", values: {} }], name: "Alex" };
  expect(validateAnswers(definition, answers, false).ok).toBe(true);
  expect(evaluateProgress(definition, answers).complete).toBe(false);
  expect(validateAnswers(definition, answers, true)).toEqual({
    ok: false,
    issues: [
      { code: "calculation_incomplete", path: ["total"] },
      { code: "calculation_incomplete", path: ["chairs"] },
    ],
  });

  const huge = {
    guests: [
      { id: "table-1", values: { guestsAtTable: Number.MAX_VALUE } },
      { id: "table-2", values: { guestsAtTable: Number.MAX_VALUE } },
    ],
    name: "Alex",
  };
  expect(validateAnswers(definition, huge, true)).toMatchObject({
    ok: false,
    issues: [
      { code: "calculation_out_of_range", path: ["total"] },
      { code: "calculation_out_of_range", path: ["chairs"] },
    ],
  });
});

it("rejects forward, self, and nonnumeric references and overly nested formulas", () => {
  let deep: Formula = { op: "value", value: 1 };
  for (let depth = 0; depth < 9; depth++) {
    deep = { op: "add", left: deep, right: { op: "value", value: 1 } };
  }

  const invalidFormulas: Formula[] = [
    { op: "field", field: "later" },
    { op: "field", field: "total" },
    { op: "sum", group: "guests", field: "name" },
    deep,
  ];
  for (const formula of invalidFormulas) {
    expect(
      validateDefinition({
        formatVersion: 2,
        steps: [
          {
            id: "form",
            fields: [
              {
                id: "guests",
                label: "Guests",
                type: "repeat",
                maxItems: 2,
                fields: [{ id: "name", label: "Name", type: "text" }],
              },
              { id: "total", label: "Total", type: "calculated", formula },
              { id: "later", label: "Later", type: "number" },
            ],
          },
        ],
      }).ok,
    ).toBe(false);
  }
});

it("uses a fallback for missing input and keeps numeric overflow visible", () => {
  const flow: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "start",
        fields: [
          { id: "quantity", type: "number", label: "Quantity" },
          {
            id: "total",
            type: "calculated",
            label: "Total",
            formula: {
              op: "fallback",
              value: {
                op: "multiply",
                left: { op: "field", field: "quantity" },
                right: { op: "value", value: 2 },
              },
              otherwise: { op: "value", value: 10 },
            },
          },
          {
            id: "dependent",
            label: "Dependent",
            type: "calculated",
            formula: {
              op: "fallback",
              value: { op: "field", field: "total" },
              otherwise: { op: "value", value: 9 },
            },
          },
        ],
      },
    ],
  };
  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected a valid fallback formula.");

  expect(validateAnswers(parsed.value, {}, true)).toEqual({
    ok: true,
    value: { total: 10, dependent: 10 },
  });
  expect(validateAnswers(parsed.value, { quantity: 0 }, true)).toEqual({
    ok: true,
    value: { quantity: 0, total: 0, dependent: 0 },
  });
  expect(validateAnswers(parsed.value, { quantity: Number.MAX_VALUE }, true)).toEqual({
    ok: false,
    issues: [
      { code: "calculation_out_of_range", path: ["total"] },
      { code: "calculation_out_of_range", path: ["dependent"] },
    ],
  });
  expect(evaluateProgress(parsed.value, { quantity: Number.MAX_VALUE })).not.toHaveProperty(
    "calculations",
  );
});
