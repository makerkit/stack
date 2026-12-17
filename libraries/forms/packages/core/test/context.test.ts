import { expect, it } from "vite-plus/test";
import {
  evaluateFinalResult,
  evaluateProgress,
  getRepeatItemFields,
  projectRespondentDefinition,
  projectHiddenFields,
  readHiddenFields,
  requiresServerContext,
  validateContext,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const definition: FlowDefinition = {
  formatVersion: 2,
  context: [
    {
      id: "segment",
      label: "CRM segment",
      type: "choice",
      required: true,
      options: [
        { id: "business", label: "Business" },
        { id: "individual", label: "Individual" },
      ],
    },
  ],
  steps: [
    {
      id: "start",
      fields: [
        { id: "segment", label: "Respondent description", type: "text" },
        {
          id: "company",
          label: "Company",
          type: "text",
          requiredWhen: {
            source: "context",
            field: "segment",
            equals: "business",
          },
        },
      ],
    },
  ],
};

it("keeps host context distinct from same-named answers and reports typed context errors", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected the context definition to validate.");

  const answers = { segment: "business" };
  expect(validateAnswers(parsed.value, answers, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["context", "segment"] }],
  });
  const needsCompany = { context: { segment: "business" } };
  expect(evaluateProgress(parsed.value, answers, undefined, needsCompany)).toMatchObject({
    complete: false,
    issues: [{ code: "required", path: ["company"] }],
  });
  expect(
    validateAnswers(parsed.value, answers, true, undefined, {
      context: { segment: "individual" },
    }),
  ).toEqual({ ok: true, value: answers });
  expect(
    validateAnswers(parsed.value, answers, true, undefined, {
      context: { segment: "unknown" },
    }),
  ).toEqual({ ok: false, issues: [{ code: "invalid_choice", path: ["context", "segment"] }] });
  expect(projectRespondentDefinition(parsed.value)).toHaveProperty("context");
});

it("rejects unknown context references in steps and repeat item rules", () => {
  const steps = [
    {
      id: "start",
      fields: [
        {
          id: "name",
          type: "text",
          label: "Name",
          visibleWhen: {
            field: "unknown",
            source: "context",
            equals: "business",
          },
        },
      ],
    },
  ];
  expect(validateDefinition({ ...definition, steps }).ok).toBe(false);
  expect(
    validateDefinition({
      ...definition,
      steps: [
        {
          id: "start",
          fields: [
            {
              id: "people",
              type: "repeat",
              label: "People",
              maxItems: 2,
              fields: [
                {
                  id: "name",
                  type: "text",
                  label: "Name",
                  visibleWhen: { source: "context", field: "unknown", equals: "business" },
                },
              ],
            },
          ],
        },
      ],
    }).ok,
  ).toBe(false);
});

it("applies repeat context to progress, row checks, and active public and private sums", () => {
  const enterprise = { source: "context", field: "enterprise", equals: true } as const;
  const lines = {
    id: "lines",
    type: "repeat",
    label: "Lines",
    maxItems: 2,
    fields: [
      { id: "seats", type: "number", label: "Seats", visibleWhen: enterprise },
      {
        id: "fee",
        type: "decimal",
        label: "Fee",
        precision: 10,
        scale: 2,
        visibleWhen: enterprise,
      },
      {
        id: "support",
        type: "choice",
        label: "Support",
        requiredWhen: enterprise,
        options: [
          { id: "standard", label: "Standard" },
          { id: "priority", label: "Priority", visibleWhen: enterprise },
        ],
      },
    ],
    checks: [
      {
        id: "minimum_fee",
        fieldId: "fee",
        assert: {
          op: "compare_fields",
          comparison: "gte",
          left: { field: "fee" },
          right: { source: "context", field: "minimum" },
        },
      },
    ],
  } as const;
  const parsed = validateDefinition({
    formatVersion: 2,
    context: [
      { id: "enterprise", type: "boolean", label: "Enterprise", defaultValue: true },
      { id: "minimum", type: "decimal", label: "Minimum", precision: 10, scale: 2 },
    ],
    steps: [
      {
        id: "quote",
        fields: [
          lines,
          {
            id: "totalFee",
            type: "calculated_decimal",
            label: "Total fee",
            precision: 12,
            scale: 2,
            formula: { op: "sum", group: "lines", field: "fee" },
          },
        ],
      },
    ],
    privateScores: [{ id: "totalSeats", formula: { op: "sum", group: "lines", field: "seats" } }],
  });
  if (!parsed.ok) throw new Error("Expected repeat context rules to validate.");

  const row = { seats: 4, fee: "12.00", support: "priority" };
  const answers = { lines: [{ id: "base", values: row }] };
  const options = { context: { minimum: "10" } };
  expect(requiresServerContext(parsed.value)).toBe(true);
  expect(getRepeatItemFields(lines, row, { definition: parsed.value, ...options })).toHaveLength(3);
  expect(evaluateProgress(parsed.value, answers, undefined, options)).toMatchObject({
    complete: true,
    decimalCalculations: { totalFee: "12.00" },
    steps: [
      {
        repeatItems: [
          {
            path: ["lines", "base"],
            fieldIds: ["seats", "fee", "support"],
            requiredFieldIds: ["support"],
            availableOptionIds: { support: ["standard", "priority"] },
          },
        ],
      },
    ],
  });
  expect(evaluateFinalResult(parsed.value, answers, undefined, options)).toMatchObject({
    ok: true,
    value: { answers: { ...answers, totalFee: "12.00" }, privateScores: { totalSeats: 4 } },
  });
  expect(
    evaluateFinalResult(parsed.value, answers, undefined, { context: { minimum: "12.01" } }),
  ).toEqual({
    ok: false,
    issues: [{ code: "check_failed", checkId: "minimum_fee", path: ["lines", "base", "fee"] }],
  });

  const consumer = { context: { enterprise: false, minimum: "10" } };
  const downgraded = { lines: [{ id: "base", values: { ...row, support: "standard" } }] };
  expect(evaluateFinalResult(parsed.value, downgraded, undefined, consumer)).toMatchObject({
    ok: true,
    value: {
      answers: { lines: [{ id: "base", values: { support: "standard" } }], totalFee: "0.00" },
      privateScores: { totalSeats: 0 },
    },
  });
});

it("resolves allowlisted hidden parameters and validates defaults and exposure", () => {
  const form = {
    ...definition,
    context: [
      { id: "segment", label: "Segment", type: "text", defaultValue: "exclusive" },
      {
        id: "campaign",
        label: "Campaign",
        type: "text",
        exposure: "client",
        queryParameter: "utm_campaign",
        defaultValue: "direct",
      },
      { id: "invited", label: "Invited", type: "boolean", queryParameter: "invite" },
      {
        id: "channels",
        label: "Channels",
        type: "multi_choice",
        queryParameter: "channel",
        options: [
          { id: "email", label: "Email" },
          { id: "web", label: "Web" },
        ],
      },
    ],
  };
  const parsed = validateDefinition(form);
  if (!parsed.ok) throw new Error("Expected hidden fields to validate.");

  const fromLink = readHiddenFields(
    parsed.value,
    new URLSearchParams(
      "utm_campaign=partner&invite=false&channel=web&channel=email&segment=spoofed",
    ),
  );
  expect(fromLink).toEqual({
    ok: true,
    value: { campaign: "partner", invited: false, channels: ["email", "web"] },
  });
  if (!fromLink.ok) throw new Error("Expected the link to validate.");

  const resolved = validateContext(parsed.value, fromLink.value);
  expect(resolved).toEqual({
    ok: true,
    value: { segment: "exclusive", ...fromLink.value },
  });
  if (!resolved.ok) throw new Error("Expected context and defaults to validate.");
  expect(projectHiddenFields(parsed.value, resolved.value)).toEqual({ campaign: "partner" });

  const respondent = projectRespondentDefinition(parsed.value);
  if (respondent.formatVersion !== 2) throw new Error("Expected a version 2 definition.");
  expect(respondent.context?.find((field) => field.id === "segment")).not.toHaveProperty(
    "defaultValue",
  );
  expect(respondent.context?.find((field) => field.id === "campaign")).toMatchObject({
    defaultValue: "direct",
  });

  expect(readHiddenFields(parsed.value, new URLSearchParams("invite=yes"))).toEqual({
    ok: false,
    issues: [{ code: "invalid_format", path: ["context", "invited"] }],
  });
  expect(
    readHiddenFields(parsed.value, new URLSearchParams("utm_campaign=a&utm_campaign=b")),
  ).toMatchObject({
    ok: false,
  });
  expect(
    validateDefinition({
      ...form,
      context: [{ id: "segment", type: "number", label: "Segment", defaultValue: "not-a-number" }],
    }).ok,
  ).toBe(false);
});

it("validates integer query text before conversion can round it", () => {
  const form = validateDefinition({
    formatVersion: 2,
    context: [
      { id: "stars", label: "Stars", type: "rating", max: 5, queryParameter: "stars" },
      {
        id: "count",
        label: "Count",
        type: "number",
        constraints: { integer: true },
        queryParameter: "n",
      },
    ],
    steps: [{ id: "start", fields: [{ id: "answer", label: "Answer", type: "text" }] }],
  });
  if (!form.ok) throw new Error("Expected integer hidden fields to validate.");

  for (const [query, id] of [
    ["stars=5.0000000000000001", "stars"],
    ["n=9007199254740990.5", "count"],
  ]) {
    expect(readHiddenFields(form.value, new URLSearchParams(query))).toEqual({
      ok: false,
      issues: [{ code: "invalid_format", path: ["context", id] }],
    });
  }
  expect(readHiddenFields(form.value, new URLSearchParams("stars=5.0&n=2.000"))).toEqual({
    ok: true,
    value: { stars: 5, count: 2 },
  });
});

it("lets the client detect a rule that depends on server-only context", () => {
  expect(requiresServerContext(projectRespondentDefinition(definition))).toBe(true);
  const client: FlowDefinition = {
    ...definition,
    context: definition.context?.map((field) => ({ ...field, exposure: "client" })) ?? [],
  };
  expect(requiresServerContext(projectRespondentDefinition(client))).toBe(false);
});

it("defers respondent preview for required server-only values even without routing rules", () => {
  for (const field of [
    {
      type: "text",
      id: "internal",
      label: "Internal",
      required: true,
      defaultValue: "server-default",
    },
    {
      type: "boolean",
      id: "internal",
      label: "Internal",
      constraints: { mustBeTrue: true },
      defaultValue: true,
    },
  ]) {
    const parsed = validateDefinition({
      formatVersion: 2,
      context: [field],
      steps: [{ id: "start", fields: [{ type: "text", id: "name", label: "Name" }] }],
    });
    if (!parsed.ok) throw new Error("Expected the server-only context to validate.");

    const respondent = projectRespondentDefinition(parsed.value);
    expect(requiresServerContext(respondent)).toBe(true);
    expect(evaluateProgress(respondent, {}).complete).toBe(false);
    expect(evaluateProgress(parsed.value, {}).complete).toBe(true);
  }
});
