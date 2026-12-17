import { expect, expectTypeOf, it } from "vite-plus/test";
import {
  defineForm,
  evaluateFinalResult,
  evaluateProgress,
  readHiddenFields,
  removeDefinitionNode,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { AnswersFor, FlowDefinition, MultiChoiceField } from "../src/index.ts";

const options = [
  { id: "travel", label: "Travel" },
  { id: "support", label: "Support" },
];
const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "details",
      fields: [
        { type: "email", id: "contact", label: "Contact email" },
        { type: "url", id: "site", label: "Website" },
        { type: "date", id: "start", label: "Start date" },
        { type: "rating", id: "quality", label: "Quality", max: 5 },
        { type: "multi_choice", id: "topics", label: "Topics", options, required: true },
        {
          type: "text",
          id: "note",
          label: "Note",
          requiredWhen: {
            op: "all",
            conditions: [
              { op: "includes", field: "topics", value: "travel" },
              { op: "gte", field: "start", value: "2028-02-29" },
            ],
          },
        },
      ],
    },
  ],
};

it("validates common field formats and uses multi-choice and dates in rules", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected the fixture to validate.");

  const answers = {
    contact: "Dev+intake@example.com",
    site: "https://example.com/forms",
    start: "2028-02-29",
    quality: 5,
    topics: ["travel", "support"],
  };
  expect(validateAnswers(parsed.value, answers, false)).toEqual({
    ok: true,
    value: { ...answers, topics: ["support", "travel"] },
  });
  expect(evaluateProgress(parsed.value, answers).complete).toBe(false);
  expect(validateAnswers(parsed.value, answers, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["note"] }],
  });
  expect(validateAnswers(parsed.value, { ...answers, start: "2028-02-28" }, true).ok).toBe(true);
  expect(validateAnswers(parsed.value, { topics: [] }, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["topics"] }],
  });
  expect(
    validateAnswers(
      parsed.value,
      {
        contact: "a..b@example.com",
        site: "https://user:secret@example.com",
        start: "1900-02-29",
        quality: 6,
        topics: ["travel", "travel"],
      },
      false,
    ),
  ).toEqual({
    ok: false,
    issues: [
      { code: "invalid_format", path: ["contact"] },
      { code: "invalid_format", path: ["site"] },
      { code: "invalid_format", path: ["start"] },
      { code: "out_of_range", path: ["quality"] },
      { code: "invalid_choice", path: ["topics"] },
    ],
  });
});

it("checks selection limits and rejects unknown options in includes rules", () => {
  const field = { type: "multi_choice", id: "topics", label: "Topics", options, maxSelections: 1 };
  const parsed = validateDefinition({ formatVersion: 1, fields: [field] });
  if (!parsed.ok) throw new Error("Expected a valid multi-choice definition.");

  expect(validateAnswers(parsed.value, { topics: ["travel", "support"] }, false)).toEqual({
    ok: false,
    issues: [{ code: "too_many_selections", path: ["topics"] }],
  });
  expect(
    validateDefinition({
      formatVersion: 2,
      steps: [
        {
          id: "start",
          fields: [field],
          branches: [{ when: { op: "includes", field: "topics", value: "unknown" }, to: null }],
        },
      ],
    }).ok,
  ).toBe(false);
});

it("preserves the selection policy when adding and removing multi-choice options", () => {
  const field = {
    type: "multi_choice",
    id: "topics",
    label: "Topics",
    options: [...options, { id: "billing", label: "Billing" }],
  } satisfies MultiChoiceField;
  const implicit = defineForm({ formatVersion: 1, fields: [field] });
  const explicit = defineForm({
    formatVersion: 1,
    fields: [{ ...field, maxSelections: 3 }],
  });

  for (const original of [implicit, explicit]) {
    const removed = removeDefinitionNode(original, ["fields", "0", "options", "2"]);
    if (!removed.ok || removed.value.kind !== "removed")
      throw new Error("Expected option removal.");

    const draft = removed.value.definition;
    if (draft.formatVersion !== 1) throw new Error("Expected a flat definition.");
    const [topics] = draft.fields;
    if (topics?.type !== "multi_choice") throw new Error("Expected a multi-choice field.");
    expect(topics.maxSelections).toBe(original === explicit ? 3 : undefined);

    const grown = defineForm({
      formatVersion: 1,
      fields: [
        {
          ...topics,
          options: [...field.options, { id: "product", label: "Product" }],
        },
      ],
    });
    const selection = { topics: ["travel", "support", "billing", "product"] };
    const result = validateAnswers(grown, selection, true);
    if (original === implicit) {
      expect(result).toEqual({ ok: true, value: { topics: [...selection.topics].sort() } });
    } else expect(result).toMatchObject({ ok: false, issues: [{ code: "too_many_selections" }] });
  }
});

it("collects local times, compares fields, and routes against a time cutoff", () => {
  const schedule = defineForm({
    formatVersion: 2,
    context: [
      {
        id: "earlyCutoff",
        type: "time",
        label: "Early cutoff",
        defaultValue: "09:00",
        queryParameter: "early",
      },
    ],
    outcomes: [
      { id: "early", label: "Early" },
      { id: "standard", label: "Standard" },
    ],
    defaultOutcome: "standard",
    steps: [
      {
        id: "hours",
        fields: [
          { id: "open", type: "time", label: "Opens at", required: true },
          { id: "close", type: "time", label: "Closes at", required: true },
        ],
        checks: [
          {
            id: "close_after_open",
            fieldId: "close",
            assert: {
              op: "compare_fields",
              left: { field: "close" },
              right: { field: "open" },
              comparison: "gt",
            },
          },
        ],
        branches: [
          {
            when: {
              op: "compare_fields",
              left: { field: "open" },
              right: { source: "context", field: "earlyCutoff" },
              comparison: "lt",
            },
            to: { outcome: "early" },
          },
        ],
      },
    ],
    privateScores: [
      { id: "opensAtEight", formula: { op: "match", field: "open", equals: "08:00" } },
    ],
  });
  expectTypeOf<AnswersFor<typeof schedule>["open"]>().toEqualTypeOf<string | undefined>();
  const hours = { open: "08:00", close: "17:30" };
  expect(evaluateFinalResult(schedule, hours)).toEqual({
    ok: true,
    value: { answers: hours, outcomeId: "early", privateScores: { opensAtEight: 1 } },
  });
  expect(evaluateProgress(schedule, { ...hours, open: "09:00" })).toMatchObject({
    complete: true,
    outcomeId: "standard",
  });
  expect(evaluateProgress(schedule, { ...hours, close: "07:30" })).toMatchObject({
    complete: false,
    issues: [{ code: "check_failed", path: ["close"], checkId: "close_after_open" }],
  });
  expect(readHiddenFields(schedule, new URLSearchParams("early=07%3A30"))).toEqual({
    ok: true,
    value: { earlyCutoff: "07:30" },
  });

  for (const invalid of ["8:00", "24:00", "12:60", "12:00:00", "12:00Z", "12:00\n"]) {
    expect(validateAnswers(schedule, { open: invalid }, false)).toEqual({
      ok: false,
      issues: [{ code: "invalid_format", path: ["open"] }],
    });
  }
  for (const valid of ["00:00", "23:59"]) {
    expect(validateAnswers(schedule, { open: valid }, false).ok).toBe(true);
  }
  expect(
    validateDefinition({
      ...schedule,
      privateScores: [{ id: "invalid", formula: { op: "match", field: "open", equals: "24:00" } }],
    }).ok,
  ).toBe(false);
});

it("rejects impossible match literals and keeps invalid repeat ratings out of preview routing", () => {
  for (const [field, equals] of [
    ["contact", "bad"],
    ["site", "ftp://example.com"],
    ["start", "2026-02-30"],
    ["quality", 99],
  ] as const) {
    expect(
      validateDefinition({
        ...definition,
        privateScores: [{ id: "score", formula: { op: "match", field, equals } }],
      }).ok,
    ).toBe(false);
  }
  const step = definition.steps[0];
  if (!step) throw new Error("Expected the fixture to have a step.");
  expect(
    validateDefinition({
      ...definition,
      steps: [
        { ...step, branches: [{ when: { op: "in", field: "quality", values: [99] }, to: null }] },
      ],
    }).ok,
  ).toBe(false);

  const parsed = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "first",
        fields: [
          {
            id: "rows",
            label: "Rows",
            type: "repeat",
            maxItems: 1,
            fields: [{ id: "stars", label: "Stars", type: "rating", max: 5 }],
          },
          {
            id: "total",
            label: "Total",
            type: "calculated",
            formula: { op: "sum", group: "rows", field: "stars" },
          },
        ],
        branches: [{ when: { op: "gt", field: "total", value: 2.5 }, to: null }],
      },
      { id: "second", fields: [{ id: "note", label: "Note", type: "text" }] },
    ],
  });
  if (!parsed.ok) throw new Error("Expected the fixture to validate.");

  const invalid = evaluateProgress(parsed.value, { rows: [{ id: "a", values: { stars: 99 } }] });
  expect(invalid).not.toHaveProperty("calculations");
  expect(invalid.steps.map((step) => step.id)).toEqual(["first", "second"]);
  expect(
    evaluateProgress(parsed.value, { rows: [{ id: "a", values: { stars: 3 } }] }).calculations,
  ).toEqual({ total: 3 });
});
