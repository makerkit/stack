import { expect, it } from "vite-plus/test";
import {
  createCustomFields,
  domainFields,
  evaluateFinalResult,
  evaluatePrivateScores,
  evaluateProgress,
  projectRespondentDefinition,
  renameDefinitionId,
  validateAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const quiz: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "quiz",
      fields: [
        {
          id: "answer",
          label: "Which option is correct?",
          type: "choice",
          options: [
            { id: "a", label: "Option A" },
            { id: "b", label: "Option B" },
          ],
        },
      ],
    },
  ],
  privateScores: [
    { id: "points", formula: { op: "match", field: "answer", equals: "b" } },
    {
      id: "weightedPoints",
      formula: {
        op: "multiply",
        left: { op: "field", field: "points" },
        right: { op: "value", value: 5 },
      },
    },
  ],
};

it("scores chosen option IDs, keeps the result private, and skips an unresolved score", () => {
  expect(validateDefinition(quiz).ok).toBe(true);
  expect(projectRespondentDefinition(quiz)).toEqual({ formatVersion: 2, steps: quiz.steps });
  expect(evaluatePrivateScores(quiz, { answer: "b" })).toEqual({ points: 1, weightedPoints: 5 });
  expect(evaluatePrivateScores(quiz, { answer: "a" })).toEqual({ points: 0, weightedPoints: 0 });
  expect(evaluatePrivateScores(quiz, {})).toEqual({});
  expect(evaluateProgress(quiz, { answer: "b" })).toEqual(evaluateProgress(quiz, { answer: "a" }));
  expect(validateAnswers(quiz, { answer: "b" }, true)).toEqual({
    ok: true,
    value: { answer: "b" },
  });
  expect(validateAnswers(quiz, { answer: "Option B" }, true)).toEqual({
    ok: false,
    issues: [{ code: "invalid_choice", path: ["answer"] }],
  });
});

it("rejects a private answer key in a public calculation, or routing based on a private score", () => {
  const step = quiz.steps[0];
  if (!step) throw new Error("Expected a quiz step.");

  expect(
    validateDefinition({
      ...quiz,
      steps: [{ ...step, branches: [{ when: { field: "points", equals: 1 }, to: null }] }],
    }).ok,
  ).toBe(false);
  expect(
    validateDefinition({
      ...quiz,
      steps: [
        {
          ...step,
          fields: [
            ...step.fields,
            {
              id: "visible",
              label: "Visible result",
              type: "calculated",
              formula: { op: "field", field: "points" },
            },
          ],
        },
      ],
    }).ok,
  ).toBe(false);
  expect(
    validateDefinition({
      ...quiz,
      steps: [
        {
          ...step,
          fields: [
            ...step.fields,
            {
              id: "visible",
              label: "Visible result",
              type: "calculated",
              formula: { op: "match", field: "answer", equals: "b" },
            },
          ],
        },
      ],
    }).ok,
  ).toBe(false);
});

it("rejects duplicate option IDs", () => {
  expect(
    validateDefinition({
      formatVersion: 1,
      fields: [
        {
          id: "choice",
          label: "Choose one",
          type: "choice",
          options: [
            { id: "a", label: "A" },
            { id: "a", label: "B" },
          ],
        },
      ],
    }).ok,
  ).toBe(false);
});

it("rejects a private quiz key that names an undeclared option", () => {
  expect(
    validateDefinition({
      ...quiz,
      privateScores: [{ id: "points", formula: { op: "match", field: "answer", equals: "c" } }],
    }).ok,
  ).toBe(false);
});

it("does not substitute a fallback for an overflowing private score", () => {
  const definition = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "quiz",
        fields: [{ type: "number", id: "answer", label: "Answer" }],
      },
    ],
    privateScores: [
      {
        id: "first",
        formula: {
          op: "multiply",
          left: { op: "field", field: "answer" },
          right: { op: "value", value: 2 },
        },
      },
      {
        id: "next",
        formula: {
          op: "fallback",
          value: { op: "field", field: "first" },
          otherwise: { op: "value", value: 10 },
        },
      },
    ],
  });
  if (!definition.ok) throw new Error("Expected a valid chained score definition.");

  expect(evaluatePrivateScores(definition.value, {})).toEqual({ next: 10 });
  expect(evaluatePrivateScores(definition.value, { answer: 0 })).toEqual({ first: 0, next: 0 });
  expect(evaluatePrivateScores(definition.value, { answer: Number.MAX_VALUE })).toEqual({});
});

it("scores only active answers and branches on previously calculated private scores", () => {
  const definition = {
    formatVersion: 2,
    steps: [
      {
        id: "quiz",
        fields: [
          { id: "show", type: "boolean", label: "Show question" },
          {
            id: "answer",
            type: "number",
            label: "Answer",
            visibleWhen: { field: "show", equals: true },
          },
        ],
      },
    ],
    privateScores: [
      { id: "base", formula: { op: "field", field: "answer" } },
      {
        id: "bonus",
        formula: {
          op: "if",
          when: { op: "gte", field: "base", value: 10 },
          value: { op: "value", value: 5 },
          otherwise: { op: "value", value: 0 },
        },
      },
    ],
  } satisfies FlowDefinition;

  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected a valid score branch.");

  expect(evaluatePrivateScores(parsed.value, { show: true, answer: 11 })).toEqual({
    base: 11,
    bonus: 5,
  });
  expect(evaluatePrivateScores(parsed.value, { show: true, answer: 9 })).toEqual({
    base: 9,
    bonus: 0,
  });
  expect(evaluatePrivateScores(parsed.value, { show: false, answer: 42, base: 99 })).toEqual({});
  expect(evaluateFinalResult(parsed.value, { show: false, answer: 42 })).toEqual({
    ok: true,
    value: { answers: { show: false }, privateScores: {} },
  });
  expect(
    validateDefinition({ ...definition, privateScores: [...definition.privateScores].reverse() })
      .ok,
  ).toBe(false);

  const renamed = renameDefinitionId(parsed.value, ["privateScores", "0"], "renamedBase");
  expect(renamed).toMatchObject({
    ok: true,
    value: {
      changedPaths: expect.arrayContaining([["privateScores", "1", "formula", "when", "field"]]),
    },
  });
  if (!renamed.ok) throw new Error("Expected the score rename to preserve its reference.");
  expect(evaluatePrivateScores(renamed.value.definition, { show: true, answer: 11 })).toEqual({
    renamedBase: 11,
    bonus: 5,
  });
});

const quizWithEndings = {
  ...quiz,
  outcomes: [
    { id: "passed", label: "Passed" },
    { id: "review", label: "Review the material" },
  ],
  defaultOutcome: "review",
  privateOutcomeRules: [
    { when: { field: "weightedPoints", op: "gte", value: 5 }, outcomeId: "passed" },
    { when: { field: "points", op: "present" }, outcomeId: "review" },
  ],
} satisfies FlowDefinition;

it("chooses the first matching private ending after validation without scoring draft progress", () => {
  const parsed = validateDefinition(quizWithEndings);
  if (!parsed.ok) throw new Error("Expected a publishable quiz.");
  const definition = parsed.value;
  expect(evaluateProgress(definition, { answer: "b" })).toEqual(
    evaluateProgress(definition, { answer: "a" }),
  );
  expect(evaluateProgress(definition, { answer: "b" })).not.toHaveProperty("outcomeId");

  expect(evaluateFinalResult(definition, { answer: "b" })).toEqual({
    ok: true,
    value: {
      answers: { answer: "b" },
      outcomeId: "passed",
      privateScores: { points: 1, weightedPoints: 5 },
    },
  });
  expect(validateFinalAnswers(definition, { answer: "a" })).toEqual({
    ok: true,
    value: { answers: { answer: "a" }, outcomeId: "review" },
  });
  expect(evaluateFinalResult(definition, {})).toEqual({
    ok: true,
    value: { answers: {}, outcomeId: "review", privateScores: {} },
  });
  expect(evaluateFinalResult(definition, { answer: "bogus" })).toEqual({
    ok: false,
    issues: [{ code: "invalid_choice", path: ["answer"] }],
  });

  const respondent = projectRespondentDefinition(definition);
  expect(respondent).not.toHaveProperty("privateScores");
  expect(respondent).not.toHaveProperty("privateOutcomeRules");
  expect(validateDefinition(respondent).ok).toBe(true);
});

it("restricts private outcome rules to declared scores and endings", () => {
  for (const rule of [
    { when: { field: "answer", equals: "a" }, outcomeId: "review" },
    { when: { field: "missing", equals: 1 }, outcomeId: "review" },
    { when: { field: "points", equals: 1 }, outcomeId: "missing" },
    { when: { field: "points", source: "context", equals: 1 }, outcomeId: "passed" },
  ]) {
    expect(validateDefinition({ ...quizWithEndings, privateOutcomeRules: [rule] }).ok).toBe(false);
  }
});

it.each(["some_row", "every_row", "no_row"] as const)(
  "resolves earlier private scores inside %s",
  (op) => {
    const definition: FlowDefinition = {
      formatVersion: 2,
      steps: [
        {
          id: "items",
          fields: [
            {
              type: "repeat",
              id: "rows",
              label: "Rows",
              maxItems: 2,
              fields: [{ id: "qty", type: "number", label: "Quantity" }],
            },
          ],
        },
      ],
      outcomes: [
        { id: "fail", label: "Fail" },
        { id: "pass", label: "Pass" },
      ],
      defaultOutcome: "fail",
      privateScores: [
        { id: "threshold", formula: { op: "value", value: 1 } },
        {
          id: "bonus",
          formula: {
            op: "if",
            when: {
              op,
              field: "rows",
              condition: {
                op: "compare_fields",
                comparison: "gt",
                left: { field: "qty" },
                right: { source: "form", field: "threshold" },
              },
            },
            value: { op: "value", value: 1 },
            otherwise: { op: "value", value: 0 },
          },
        },
      ],
      privateOutcomeRules: [{ when: { field: "bonus", equals: 1 }, outcomeId: "pass" }],
    };
    const parsed = validateDefinition(definition);
    if (!parsed.ok) throw new Error("Expected valid scoring rules");
    for (const qty of [0, 2]) {
      const matches = op === "no_row" ? qty <= 1 : qty > 1;
      expect(
        evaluateFinalResult(parsed.value, { rows: [{ id: "a", values: { qty } }] }),
      ).toMatchObject({
        ok: true,
        value: {
          privateScores: { threshold: 1, bonus: Number(matches) },
          outcomeId: matches ? "pass" : "fail",
        },
      });
    }
  },
);

const codes = createCustomFields(domainFields);
const byCountry: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "s",
      fields: [
        {
          type: "custom",
          id: "country",
          label: "Country",
          extension: "country_code",
          version: 1,
          config: null,
          projection: "text",
        },
        {
          type: "text",
          id: "state",
          label: "State",
          required: true,
          visibleWhen: { field: "country", equals: "US" },
        },
        { type: "text", id: "phone", label: "Phone", constraints: { minLength: 5 } },
      ],
    },
  ],
  privateScores: [{ id: "score", formula: { op: "match", field: "country", equals: "US" } }],
};
const location = { country: { type: "custom", value: "us" }, state: "WA" } as const;

it("keeps a normalized condition active during an unrelated invalid edit", () => {
  expect(validateDefinition(byCountry, codes).ok).toBe(true);
  const progress = evaluateProgress(byCountry, { ...location, phone: "1" }, codes);
  expect(progress.complete).toBe(false);
  expect(progress.steps[0]?.requiredFieldIds).toContain("state");
});
it("normalizes projected custom answers consistently in score previews and finalization", () => {
  expect(evaluateFinalResult(byCountry, location, codes)).toMatchObject({
    ok: true,
    value: { privateScores: { score: 1 } },
  });
  expect(evaluatePrivateScores(byCountry, location, { customFields: codes })).toEqual({ score: 1 });
});

it("keeps normalized projections across repeat rows while one cell is invalid", () => {
  const form: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          {
            type: "repeat",
            id: "rows",
            label: "Rows",
            maxItems: 3,
            fields: byCountry.steps[0]!.fields,
          },
        ],
      },
    ],
    privateScores: [
      {
        id: "score",
        formula: { op: "count", group: "rows", where: { field: "country", equals: "US" } },
      },
    ],
  };
  expect(validateDefinition(form, codes).ok).toBe(true);
  const answers = {
    rows: [
      { id: "a", values: { ...location, phone: "1" } },
      { id: "b", values: location },
    ],
  };
  const progress = evaluateProgress(form, answers, codes);
  expect(progress.complete).toBe(false);
  expect(progress.steps[0]?.repeatItems?.map((row) => row.requiredFieldIds)).toEqual([
    ["state"],
    ["state"],
  ]);
  expect(evaluatePrivateScores(form, answers, { customFields: codes })).toEqual({ score: 2 });
});

it("keeps rejected custom values out of visibility and scoring", () => {
  const form: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          {
            type: "custom",
            id: "pct",
            extension: "percentage",
            version: 1,
            label: "Percentage",
            config: null,
            projection: "number",
          },
          {
            type: "text",
            id: "extra",
            label: "Extra",
            visibleWhen: { field: "pct", op: "gt", value: 100 },
          },
        ],
      },
    ],
    privateScores: [{ id: "score", formula: { op: "field", field: "pct" } }],
  };
  const invalid = { pct: { type: "custom", value: 150 } } as const;
  const progress = evaluateProgress(form, invalid, codes, { includeStepIssues: true });
  expect(progress.issues).toMatchObject([{ code: "invalid_custom_value" }]);
  expect(progress.steps[0]?.fieldIds).toEqual(["pct"]);
  expect(progress.steps[0]?.issues).toMatchObject([{ code: "invalid_custom_value" }]);
  expect(evaluatePrivateScores(form, invalid, { customFields: codes })).toEqual({});
});

it("keeps unparseable repeat input out of projected scores and calculations", () => {
  const formula = { op: "sum", group: "rows", field: "pct" } as const;
  const form: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          {
            id: "rows",
            label: "Rows",
            type: "repeat",
            maxItems: 2,
            fields: [
              {
                type: "custom",
                id: "pct",
                extension: "percentage",
                version: 1,
                label: "Percentage",
                config: null,
                projection: "number",
              },
              {
                id: "colors",
                type: "multi_choice",
                label: "Colors",
                options: [
                  { id: "a", label: "A" },
                  { id: "b", label: "B" },
                ],
              },
            ],
          },
          { type: "calculated", id: "total", label: "Total", formula },
        ],
      },
    ],
    privateScores: [{ id: "score", formula }],
  };
  expect(validateDefinition(form, codes).ok).toBe(true);
  const answers = {
    rows: [{ id: "one", values: { pct: { type: "custom", value: 150 }, colors: ["a", "a"] } }],
  } as const;
  const progress = evaluateProgress(form, answers, codes, { includeStepIssues: true });
  expect(progress.steps[0]?.issues?.length).toBeGreaterThan(0);
  expect(progress.calculations?.total).toBeUndefined();
  expect(evaluatePrivateScores(form, answers, { customFields: codes })).toEqual({});
});
