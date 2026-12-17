import { describe, expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  requiresServerContext,
  validateAnswers,
  validateCheckpointAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { FlatDefinition, FlowDefinition } from "../src/index.ts";

const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "choose",
      fields: [{ id: "business", label: "Business", type: "boolean", required: true }],
      branches: [{ when: { field: "business", equals: false }, to: "finish" }],
    },
    {
      id: "billing",
      fields: [{ id: "invoice", label: "Need invoice", type: "boolean" }],
    },
    {
      id: "finish",
      fields: [
        {
          id: "contact",
          label: "Contact",
          type: "text",
          requiredWhen: { field: "invoice", equals: true },
        },
        {
          id: "company",
          label: "Company",
          type: "text",
          visibleWhen: { field: "business", equals: true },
        },
      ],
    },
  ],
};

describe("ordered conditional flow", () => {
  it("rejects cyclic jumps, forward answer references, and incorrectly typed conditions", () => {
    const invalidSteps = [
      {
        id: "choose",
        fields: [{ id: "business", label: "Business", type: "boolean" }],
        branches: [{ when: { field: "business", equals: true }, to: "choose" }],
      },
      {
        id: "choose",
        fields: [{ id: "business", label: "Business", type: "boolean" }],
        branches: [{ when: { field: "invoice", equals: true }, to: "finish" }],
      },
      {
        id: "choose",
        fields: [{ id: "business", label: "Business", type: "boolean" }],
        branches: [{ when: { field: "business", equals: "yes" }, to: "finish" }],
      },
    ];

    expect(validateDefinition(definition).ok).toBe(true);
    for (const step of invalidSteps) {
      expect(
        validateDefinition({
          formatVersion: 2,
          steps: [step, ...definition.steps.slice(1)],
        }).ok,
      ).toBe(false);
    }
  });

  it("retains skipped draft answers and never lets them control the active route", () => {
    const answers = { business: false, invoice: true, company: "Example Inc." };
    expect(validateAnswers(definition, answers, false)).toEqual({ ok: true, value: answers });
    expect(validateAnswers(definition, answers, true)).toEqual({
      ok: true,
      value: { business: false },
    });
    expect(evaluateProgress(definition, answers)).toEqual({
      complete: true,
      steps: [
        { id: "choose", fieldIds: ["business"], requiredFieldIds: ["business"], complete: true },
        { id: "finish", fieldIds: ["contact"], requiredFieldIds: [], complete: true },
      ],
    });
  });

  it("reactivates valid retained values and checks active conditional requirements", () => {
    const answers = { business: true, invoice: true, company: "Example Inc." };
    expect(validateAnswers(definition, answers, true)).toEqual({
      ok: false,
      issues: [{ code: "required", path: ["contact"] }],
    });
    expect(
      evaluateProgress(definition, { ...answers, contact: "Alex" }).steps.at(-1),
    ).toMatchObject({ requiredFieldIds: ["contact"], complete: true });
    expect(validateAnswers(definition, { ...answers, contact: "Alex" }, true)).toEqual({
      ok: true,
      value: { ...answers, contact: "Alex" },
    });
  });
});

it("rejects an invalid branch target even when the caller skips definition validation", () => {
  const malformed: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "loop",
        fields: [{ id: "flag", label: "Flag", type: "boolean" }],
        branches: [{ when: { field: "flag", equals: true }, to: "loop" }],
      },
    ],
  };
  const answers = { flag: true };
  expect(() => evaluateProgress(malformed, answers)).toThrow("existing later step");
  expect(() => validateAnswers(malformed, answers, true)).toThrow("existing later step");
});

it.each(["a", "missing"])("validates choice option %s in fields and branches", (option) => {
  const condition = { field: "choice", equals: option };
  const choice = {
    id: "choice",
    label: "Choice",
    type: "choice",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  };
  const details = { id: "details", label: "Details", type: "text" };

  const steps = [
    { id: "first", fields: [choice, { ...details, visibleWhen: condition }] },
    { id: "first", fields: [choice, { ...details, requiredWhen: condition }] },
    { id: "first", fields: [choice, details], branches: [{ when: condition, to: null }] },
  ];

  for (const step of steps) {
    const check = validateDefinition({ formatVersion: 2, steps: [step] });
    expect(check.ok).toBe(option === "a");
  }
});

describe("step layout", () => {
  const fields = [
    { id: "business", label: "Business", type: "boolean" },
    {
      id: "company",
      label: "Company",
      type: "text",
      requiredWhen: { field: "business", equals: true },
    },
  ];

  it("round trips ordered public layout while keeping the evaluation order", () => {
    const layout = [
      { type: "heading", text: "Your organization" },
      { type: "field", field: "company" },
      { type: "paragraph", text: "Enter your registered name." },
      { type: "field", field: "business" },
    ];
    const parsed = validateDefinition({
      formatVersion: 2,
      steps: [{ id: "intake", fields, layout }],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok || parsed.value.formatVersion !== 2) return;

    expect(parsed.value.steps[0]?.layout).toEqual(layout);
    expect(validateAnswers(parsed.value, { business: true }, true)).toEqual({
      ok: false,
      issues: [{ code: "required", path: ["company"] }],
    });
    expect(evaluateProgress(parsed.value, { business: true }).steps[0]?.fieldIds).toEqual([
      "business",
      "company",
    ]);
  });

  it("keeps content-only steps in the route without inventing an input", () => {
    const welcome = {
      id: "welcome",
      fields: [],
      layout: [{ type: "heading", text: "Welcome" }],
    };
    const parsed = validateDefinition({
      formatVersion: 2,
      steps: [welcome, { id: "details", fields }],
    });
    if (!parsed.ok) throw new Error("Expected a publishable content-only step.");

    expect(evaluateProgress(parsed.value, {}).steps[0]).toEqual({
      id: "welcome",
      fieldIds: [],
      requiredFieldIds: [],
      complete: true,
    });
    expect(validateAnswers(parsed.value, {}, true)).toEqual({ ok: true, value: {} });

    for (const layout of [undefined, [], [{ type: "field", field: "business" }]]) {
      expect(
        validateDefinition({
          formatVersion: 2,
          steps: [{ ...welcome, layout }],
        }).ok,
      ).toBe(false);
    }
  });

  it("rejects missing, repeated, foreign, and malformed placements", () => {
    const business = { type: "field", field: "business" };
    const company = { type: "field", field: "company" };
    const invalidLayouts = [
      [business],
      [business, business, company],
      [business, company, { type: "field", field: "from_other_step" }],
      [business, company, { type: "heading", text: "   " }],
      [business, company, { type: "paragraph", text: "x".repeat(2_001) }],
      [business, company, { type: "paragraph", text: "hello", extra: true }],
      [
        business,
        company,
        ...Array.from({ length: 5 }, () => ({ type: "paragraph", text: "x".repeat(2_000) })),
      ],
    ];

    for (const layout of invalidLayouts) {
      expect(
        validateDefinition({ formatVersion: 2, steps: [{ id: "intake", fields, layout }] }).ok,
      ).toBe(false);
    }
  });
});

it("reports the same rejection in direct preview and finalization for invalid top-level or inactive answers", () => {
  for (const answers of [
    { business: false, typo: "wrong" },
    { business: false, invoice: "not a boolean" },
    { business: true, invoice: true },
  ]) {
    const completion = validateAnswers(definition, answers, true);
    if (completion.ok) throw new Error("Expected the fixture to fail finalization.");
    expect(evaluateProgress(definition, answers)).toMatchObject({
      complete: false,
      issues: completion.issues,
    });
  }

  const flat = {
    formatVersion: 1,
    fields: [{ id: "name", label: "Name", type: "text" }],
  } as const;
  expect(evaluateProgress(flat, { name: "Alex", typo: "wrong" })).toMatchObject({
    complete: false,
    steps: [{ id: "form", complete: false }],
    issues: [{ code: "unknown_field", path: ["typo"] }],
  });
});

it("explains branch evaluation in order and stops the trace at the first match", () => {
  const form: FlowDefinition = {
    formatVersion: 2,
    context: [{ id: "segment", label: "Segment", type: "text" }],
    steps: [
      {
        id: "start",
        fields: [
          { id: "region", label: "Region", type: "text" },
          { id: "irrelevant", label: "Irrelevant", type: "text" },
          { id: "partner", label: "Partner", type: "boolean" },
        ],
        branches: [
          {
            when: {
              op: "all",
              conditions: [
                {
                  op: "any",
                  conditions: [
                    { field: "irrelevant", equals: "yes" },
                    { field: "partner", equals: true },
                  ],
                },
                { field: "region", equals: "EU" },
                { op: "not", condition: { field: "region", equals: "US" } },
                { source: "context", field: "segment", equals: "pilot" },
              ],
            },
            to: "extra",
          },
          { when: { field: "partner", equals: false }, to: "extra" },
          { when: { field: "partner", equals: true }, to: "finish" },
          { when: { field: "partner", equals: true }, to: "extra" },
        ],
      },
      { id: "extra", fields: [{ id: "details", label: "Details", type: "text" }] },
      { id: "finish", fields: [{ id: "summary", label: "Summary", type: "text" }] },
    ],
  };

  const answers = { partner: true };
  const progress = evaluateProgress(form, answers);
  const explained = evaluateProgress(form, answers, undefined, { explain: true });

  expect(progress.steps.map((step) => step.id)).toEqual(["start", "finish"]);
  expect(explained).toEqual({
    ...progress,
    branchTrace: [
      {
        stepId: "start",
        results: ["unresolved", "not_matched", "matched"],
        unresolved: [
          {
            branchIndex: 0,
            inputs: [
              { source: "answer", fieldId: "region" },
              { source: "context", fieldId: "segment" },
            ],
          },
        ],
      },
    ],
  });
  expect(evaluateProgress(form, { partner: false }).branchTrace).toBeUndefined();
});

it("marks consent and minimum-sized repeats as required", () => {
  const form: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "intake",
        fields: [
          { id: "consent", type: "boolean", label: "Consent", constraints: { mustBeTrue: true } },
          {
            id: "guests",
            type: "repeat",
            label: "Guests",
            minItems: 1,
            maxItems: 2,
            fields: [{ id: "name", type: "text", label: "Name" }],
          },
        ],
      },
    ],
  };

  const progress = evaluateProgress(form, {});
  expect(progress.steps[0]?.requiredFieldIds).toEqual(["consent", "guests"]);
  expect(progress.issues).toEqual([
    { code: "required", path: ["consent"] },
    { code: "required", path: ["guests"] },
  ]);
});

it("validates ordering across date fields while preserving incomplete and invalid drafts", () => {
  const dates: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "booking",
        checkpoint: true,
        fields: [
          { id: "required", type: "boolean", label: "Dates confirmed" },
          { id: "start", type: "date", label: "Start date", required: true },
          { id: "end", type: "date", label: "End date", required: true },
        ],
        checks: [
          {
            id: "after_start",
            fieldId: "end",
            when: { field: "required", equals: true },
            assert: {
              op: "compare_fields",
              left: { field: "end" },
              right: { field: "start" },
              comparison: "gt",
            },
          },
        ],
      },
    ],
  };
  const parsed = validateDefinition(dates);
  if (!parsed.ok) throw new Error("Expected a valid date check.");

  const invalid = { required: true, start: "2026-04-10", end: "2026-04-09" };
  const issues = [{ code: "check_failed", path: ["end"], checkId: "after_start" }];
  expect(validateAnswers(parsed.value, invalid, false)).toEqual({ ok: true, value: invalid });
  expect(
    evaluateProgress(parsed.value, invalid, undefined, { includeDraftIssues: true }),
  ).toMatchObject({ complete: false, issues, draftIssues: [] });
  expect(validateAnswers(parsed.value, invalid, true)).toEqual({ ok: false, issues });
  expect(validateCheckpointAnswers(parsed.value, "booking", invalid)).toEqual({
    ok: false,
    issues,
  });
  expect(validateAnswers(parsed.value, { ...invalid, required: false }, true).ok).toBe(true);
  expect(validateAnswers(parsed.value, { ...invalid, end: "2026-04-11" }, true).ok).toBe(true);
  expect(evaluateProgress(parsed.value, { required: true, start: invalid.start }).issues).toEqual([
    { code: "required", path: ["end"] },
  ]);
});

it("distinguishes draft errors from completion issues on a flat form", () => {
  const form = {
    formatVersion: 1,
    fields: [{ id: "email", label: "Email", type: "email", required: true }],
  } satisfies FlatDefinition;
  const options = { includeDraftIssues: true };

  expect(evaluateProgress(form, {}, undefined, options)).toMatchObject({
    complete: false,
    draftIssues: [],
    issues: [{ code: "required", path: ["email"] }],
  });
  expect(evaluateProgress(form, { email: "unfinished@" }, undefined, options)).toMatchObject({
    complete: false,
    draftIssues: [{ code: "invalid_format", path: ["email"] }],
  });
  expect(evaluateProgress(form, {})).not.toHaveProperty("draftIssues");
});

it("compares exact decimals of different scales and recognizes a server context operand", () => {
  const comparison = {
    op: "compare_fields",
    left: { field: "amount" },
    right: { source: "context", field: "minimum" },
    comparison: "eq",
  } as const;
  const step = {
    id: "intake",
    fields: [{ id: "amount", type: "decimal", label: "Amount", precision: 21, scale: 2 }],
    checks: [{ id: "matches_quote", assert: comparison }],
  } as const;
  const form: FlowDefinition = {
    formatVersion: 2,
    context: [{ id: "minimum", type: "decimal", label: "Minimum", precision: 22, scale: 3 }],
    steps: [step],
  };
  const parsed = validateDefinition(form);
  if (!parsed.ok) throw new Error("Expected a valid comparison.");

  expect(requiresServerContext(parsed.value)).toBe(true);
  const answers = { amount: "9007199254740993.01" };
  expect(
    evaluateProgress(parsed.value, answers, undefined, {
      context: { minimum: "9007199254740993.010" },
    }).complete,
  ).toBe(true);
  expect(
    evaluateProgress(parsed.value, answers, undefined, {
      context: { minimum: "9007199254740993.011" },
    }).issues,
  ).toEqual([{ code: "check_failed", path: ["steps", "intake"], checkId: "matches_quote" }]);

  const malformed = { ...step, fields: [{ id: "amount", label: "Amount", type: "text" }] };
  expect(validateDefinition({ ...form, steps: [malformed] }).ok).toBe(false);
});
