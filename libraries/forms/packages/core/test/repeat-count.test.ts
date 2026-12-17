import { expect, it } from "vite-plus/test";
import { evaluateFinalResult, evaluateProgress, validateDefinition } from "../src/index.ts";
import type { FlowDefinition, RepeatCount } from "../src/index.ts";

const qualified = {
  op: "count",
  group: ["teams", "members"],
  where: { field: "qualified", equals: true },
} as const satisfies RepeatCount;

const definition = {
  formatVersion: 2,
  defaultOutcome: "waiting",
  outcomes: [
    { id: "waiting", label: "Waiting" },
    { id: "ready", label: "Ready" },
  ],
  steps: [
    {
      id: "intake",
      fields: [
        {
          id: "teams",
          type: "repeat",
          label: "Teams",
          maxItems: 3,
          fields: [
            { id: "include", type: "boolean", label: "Include members" },
            {
              id: "members",
              type: "repeat",
              label: "Members",
              maxItems: 3,
              visibleWhen: { field: "include", equals: true },
              fields: [{ id: "qualified", type: "boolean", label: "Qualified" }],
            },
          ],
        },
        {
          id: "qualifiedCount",
          type: "calculated",
          label: "Qualified members",
          formula: qualified,
        },
        {
          id: "total",
          type: "calculated_decimal",
          label: "Total members",
          precision: 4,
          scale: 2,
          formula: { op: "count", group: ["teams", "members"] },
        },
      ],
      branches: [
        { when: { op: "gte", field: "qualifiedCount", value: 2 }, to: { outcome: "ready" } },
      ],
    },
  ],
  privateScores: [{ id: "eligible", formula: qualified }],
} as const satisfies FlowDefinition;

function parsedDefinition() {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected a valid repeat count definition.");
  return parsed.value;
}

it("counts active nested rows and uses the filtered integer result in routing and scoring", () => {
  const members = [
    { id: "alice", values: { qualified: true } },
    { id: "sam", values: { qualified: true } },
    { id: "lee", values: { qualified: false } },
  ];
  const result = evaluateFinalResult(parsedDefinition(), {
    teams: [
      { id: "active", values: { include: true, members } },
      { id: "inactive", values: { include: false, members } },
    ],
  });
  expect(result).toMatchObject({
    ok: true,
    value: {
      outcomeId: "ready",
      answers: { qualifiedCount: 2, total: "3.00" },
      privateScores: { eligible: 2 },
    },
  });
});

it("distinguishes empty lists from missing lists or undecided inclusion", () => {
  const parsed = parsedDefinition();
  expect(evaluateFinalResult(parsed, { teams: [] })).toMatchObject({
    ok: true,
    value: { outcomeId: "waiting", answers: { qualifiedCount: 0, total: "0.00" } },
  });
  expect(evaluateProgress(parsed, {}).issues).toMatchObject([
    { code: "calculation_incomplete", path: ["qualifiedCount"] },
    { code: "calculation_incomplete", path: ["total"] },
  ]);
  expect(
    evaluateProgress(parsed, {
      teams: [{ id: "active", values: { include: true, members: [{ id: "member", values: {} }] } }],
    }).issues,
  ).toMatchObject([{ code: "calculation_incomplete", path: ["qualifiedCount"] }]);
});

it("rejects a count with a target field or an unknown nested group", () => {
  for (const formula of [
    { ...qualified, field: "qualified" },
    { ...qualified, group: ["teams", "missing"] },
  ]) {
    const step = definition.steps[0];
    const input = {
      ...definition,
      steps: [
        {
          ...step,
          fields: [step.fields[0], { ...step.fields[1], formula }, step.fields[2]],
        },
      ],
    };
    expect(validateDefinition(input).ok).toBe(false);
  }
});
