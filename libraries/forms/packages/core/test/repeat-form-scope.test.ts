import { expect, it } from "vite-plus/test";
import { evaluateFinalResult, evaluateProgress, validateDefinition } from "../src/index.ts";
import type { FlowDefinition, RepeatField } from "../src/index.ts";

const europeanMarket = { source: "form", field: "market", equals: "eu" } as const;
const allocations: RepeatField = {
  id: "allocations",
  type: "repeat",
  label: "Allocations",
  maxItems: 2,
  fields: [
    {
      id: "venue",
      type: "choice",
      label: "Venue",
      options: [
        { id: "global", label: "Global" },
        { id: "regional", label: "Regional", visibleWhen: europeanMarket },
      ],
    },
  ],
};
const lines: RepeatField = {
  id: "lines",
  type: "repeat",
  label: "Lines",
  maxItems: 2,
  fields: [
    { id: "market", type: "text", label: "Internal line description" },
    { id: "units", type: "number", label: "Regional units", visibleWhen: europeanMarket },
    { id: "amount", type: "decimal", label: "Amount", precision: 10, scale: 2, required: true },
    allocations,
  ],
  checks: [
    {
      id: "above_minimum",
      fieldId: "amount",
      assert: {
        op: "compare_fields",
        comparison: "gte",
        left: { field: "amount" },
        right: { source: "form", field: "minimum" },
      },
    },
  ],
};
const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "start",
      fields: [{ id: "skipMarket", type: "boolean", label: "Skip market selection" }],
      branches: [{ when: { field: "skipMarket", equals: true }, to: "entry" }],
    },
    {
      id: "market",
      fields: [
        {
          id: "market",
          type: "choice",
          label: "Market",
          options: [
            { id: "eu", label: "Europe" },
            { id: "us", label: "United States" },
          ],
        },
      ],
    },
    {
      id: "entry",
      fields: [
        { id: "minimum", type: "decimal", label: "Minimum", precision: 12, scale: 3 },
        lines,
        {
          id: "total",
          type: "calculated",
          label: "Total regional units",
          formula: { op: "sum", group: "lines", field: "units" },
        },
      ],
    },
  ],
  privateScores: [{ id: "regionalUnits", formula: { op: "sum", group: "lines", field: "units" } }],
};
const row = { market: "us", units: 4, amount: "12.00" };

function quote(venue: string) {
  return {
    market: "eu",
    minimum: "11.999",
    lines: [
      { id: "primary", values: { ...row, allocations: [{ id: "first", values: { venue } }] } },
    ],
  };
}

it("resolves repeat rules from active earlier form answers on every evaluation", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected the form-scoped rules to validate.");

  const european = quote("regional");
  const progress = evaluateProgress(parsed.value, european);
  const entry = progress.steps.find(({ id }) => id === "entry");
  expect(entry?.repeatItems).toMatchObject([
    { path: ["lines", "primary"], fieldIds: ["market", "units", "amount", "allocations"] },
    {
      path: ["lines", "primary", "allocations", "first"],
      availableOptionIds: { venue: ["global", "regional"] },
    },
  ]);
  expect(evaluateFinalResult(parsed.value, european)).toMatchObject({
    ok: true,
    value: { answers: { ...european, total: 4 }, privateScores: { regionalUnits: 4 } },
  });

  expect(evaluateFinalResult(parsed.value, { ...european, minimum: "12.001" })).toEqual({
    ok: false,
    issues: [
      { code: "check_failed", path: ["lines", "primary", "amount"], checkId: "above_minimum" },
    ],
  });

  const marketChanged = evaluateProgress(parsed.value, { ...european, market: "us" });
  const marketSkipped = evaluateProgress(parsed.value, { ...european, skipMarket: true });
  for (const progress of [marketChanged, marketSkipped]) {
    expect(progress.calculations).toEqual({ total: 0 });
    expect(progress.issues).toEqual([
      { code: "invalid_choice", path: ["lines", "primary", "allocations", "first", "venue"] },
    ]);
  }
  expect(evaluateFinalResult(parsed.value, { ...quote("global"), skipMarket: true })).toEqual({
    ok: true,
    value: {
      answers: {
        skipMarket: true,
        minimum: "11.999",
        lines: [
          {
            id: "primary",
            values: {
              market: "us",
              amount: "12.00",
              allocations: [{ id: "first", values: { venue: "global" } }],
            },
          },
        ],
        total: 0,
      },
      privateScores: { regionalUnits: 0 },
    },
  });
});

it("rejects forward form references and form references outside repeats", () => {
  const laterMarket = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "entry",
        fields: [
          {
            id: "rows",
            label: "Rows",
            type: "repeat",
            maxItems: 2,
            fields: [{ id: "name", label: "Name", type: "text", visibleWhen: europeanMarket }],
          },
          { id: "market", label: "Market", type: "text" },
        ],
      },
    ],
  });
  expect(laterMarket.ok).toBe(false);

  const topLevel = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "entry",
        fields: [
          { id: "market", label: "Market", type: "text" },
          { id: "name", label: "Name", type: "text", visibleWhen: europeanMarket },
        ],
      },
    ],
  });
  expect(topLevel.ok).toBe(false);
});
