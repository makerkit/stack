import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  getRepeatItemFields,
  parseRepeatItems,
  validateAnswers,
  validateCheckpointAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition, RepeatField } from "../src/index.ts";

const stays: RepeatField = {
  id: "stays",
  label: "Stays",
  type: "repeat",
  maxItems: 4,
  fields: [
    { id: "arrival", label: "Arrival", type: "date", required: true },
    { id: "overnight", label: "Overnight stay", type: "boolean" },
    {
      id: "departure",
      label: "Departure",
      type: "date",
      visibleWhen: { field: "overnight", equals: true },
      required: true,
    },
  ],
  checks: [
    {
      id: "after_arrival",
      fieldId: "departure",
      assert: {
        op: "compare_fields",
        comparison: "gt",
        left: { field: "departure" },
        right: { field: "arrival" },
      },
    },
  ],
};

function itinerary(group: RepeatField): FlowDefinition {
  return {
    formatVersion: 2,
    steps: [
      {
        id: "itinerary",
        checkpoint: true,
        fields: [
          { id: "parent", label: "Parent input", type: "boolean" },
          { id: "trips", label: "Trips", type: "repeat", maxItems: 2, fields: [group] },
        ],
      },
    ],
  };
}

it("checks nested rows in progress, checkpoints, and finalization", () => {
  const parsed = validateDefinition(itinerary(stays));
  if (!parsed.ok) throw new Error("Expected the itinerary to validate.");

  const arrival = "2027-01-10";
  const hidden = { id: "day", values: { arrival, overnight: false, departure: "2027-01-01" } };
  const missing = { id: "missing", values: { arrival, overnight: true } };
  const invalid = {
    id: "weekend",
    values: { arrival, overnight: true, departure: "2027-01-09" },
  };
  const answers = { trips: [{ id: "spring", values: { stays: [hidden, missing, invalid] } }] };
  const issues = [
    { code: "required", path: ["trips", "spring", "stays", "missing", "departure"] },
    {
      code: "check_failed",
      path: ["trips", "spring", "stays", "weekend", "departure"],
      checkId: "after_arrival",
    },
  ];

  expect(validateAnswers(parsed.value, answers, false)).toEqual({ ok: true, value: answers });
  const progress = evaluateProgress(parsed.value, answers);
  expect(progress.complete).toBe(false);
  expect(progress.steps[0]?.complete).toBe(false);
  expect(progress.issues).toEqual(issues);
  expect(validateCheckpointAnswers(parsed.value, "itinerary", answers)).toEqual({
    ok: false,
    issues,
  });
  expect(validateFinalAnswers(parsed.value, answers)).toEqual({ ok: false, issues });

  const corrected = { ...invalid, values: { ...invalid.values, departure: "2027-01-12" } };
  expect(
    validateFinalAnswers(parsed.value, {
      trips: [{ id: "spring", values: { stays: [hidden, corrected] } }],
    }),
  ).toEqual({
    ok: true,
    value: {
      answers: {
        trips: [
          {
            id: "spring",
            values: { stays: [{ id: "day", values: { arrival, overnight: false } }, corrected] },
          },
        ],
      },
    },
  });
});

it("reports an out-of-scope repeat check at its nested definition path", () => {
  expect(
    validateDefinition(
      itinerary({
        ...stays,
        checks: [{ id: "parent_match", assert: { field: "parent", equals: true } }],
      }),
    ),
  ).toEqual({
    ok: false,
    issues: [
      {
        code: "invalid",
        path: ["steps", "0", "fields", "1", "fields", "0", "checks", "0", "assert"],
      },
    ],
  });
});

const attendees: RepeatField = {
  id: "attendees",
  label: "Attendees",
  type: "repeat",
  minItems: 1,
  maxItems: 2,
  fields: [{ id: "name", label: "Name", type: "text", required: true }],
};

const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "booking",
      fields: [
        { id: "group", label: "Group purchase", type: "boolean", required: true },
        { ...attendees, visibleWhen: { field: "group", equals: true } },
      ],
    },
  ],
};

it("accepts bounded repeats and rejects item fields as routing references", () => {
  expect(validateDefinition(definition).ok).toBe(true);
  expect(
    validateDefinition({
      formatVersion: 2,
      steps: [
        {
          id: "booking",
          fields: [attendees],
          branches: [{ when: { field: "name", equals: "Sam" }, to: null }],
        },
      ],
    }).ok,
  ).toBe(false);
});

it("keeps an incomplete item in a draft and reports missing answers by stable item ID", () => {
  const answers = { group: true, attendees: [{ id: "guest-1", values: {} }] };

  expect(validateAnswers(definition, answers, false)).toEqual({ ok: true, value: answers });
  expect(evaluateProgress(definition, answers).complete).toBe(false);
  expect(validateAnswers(definition, answers, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["attendees", "guest-1", "name"] }],
  });
});

it("enforces duplicate IDs and item bounds on drafts and the minimum on finalization", () => {
  const item = { id: "guest-1", values: { name: "Sam" } };
  expect(
    validateAnswers(definition, { group: true, attendees: [item, item] }, false),
  ).toMatchObject({ ok: false, issues: [{ code: "duplicate", path: ["attendees", "guest-1"] }] });
  const tooMany = [item, { ...item, id: "guest-2" }, { ...item, id: "guest-3" }];
  expect(validateAnswers(definition, { group: true, attendees: tooMany }, false)).toMatchObject({
    ok: false,
    issues: [{ code: "too_many_items", path: ["attendees"] }],
  });

  expect(validateAnswers(definition, { group: true, attendees: [] }, false).ok).toBe(true);
  expect(validateAnswers(definition, { group: true, attendees: [] }, true)).toMatchObject({
    ok: false,
    issues: [{ code: "too_few_items", path: ["attendees"] }],
  });
});

it("retains an inactive repeat in a draft and omits it from the finalized answer set", () => {
  const answers = { group: false, attendees: [{ id: "guest-1", values: {} }] };
  expect(validateAnswers(definition, answers, false)).toEqual({ ok: true, value: answers });
  expect(validateAnswers(definition, answers, true)).toEqual({
    ok: true,
    value: { group: false },
  });
});

it("identifies malformed child values by item ID even after reordering", () => {
  const valid = { id: "guest-1", values: { name: "Sam" } };
  const invalid = { id: "guest-2", values: { name: "x".repeat(4097) } };

  for (const items of [
    [valid, invalid],
    [invalid, valid],
  ]) {
    expect(validateAnswers(definition, { group: true, attendees: items }, false)).toEqual({
      ok: false,
      issues: [{ code: "too_long", path: ["attendees", "guest-2", "name"] }],
    });
  }
});

const meals: RepeatField = {
  id: "meals",
  label: "Meals",
  type: "repeat",
  minItems: 1,
  maxItems: 2,
  fields: [{ id: "vegetarian", label: "Vegetarian", type: "boolean", required: true }],
};

const nestedDefinition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "booking",
      fields: [
        { id: "group", label: "Group purchase", type: "boolean" },
        {
          ...attendees,
          fields: [...attendees.fields, meals],
          visibleWhen: { field: "group", equals: true },
        },
      ],
    },
  ],
};

it("keeps nested drafts and reports required values by their full item path", () => {
  const answers = {
    group: true,
    attendees: [{ id: "guest-1", values: { name: "Sam", meals: [{ id: "dinner", values: {} }] } }],
  };

  expect(validateDefinition(nestedDefinition).ok).toBe(true);
  expect(validateAnswers(nestedDefinition, answers, false)).toEqual({ ok: true, value: answers });
  expect(evaluateProgress(nestedDefinition, answers).complete).toBe(false);
  expect(validateAnswers(nestedDefinition, answers, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["attendees", "guest-1", "meals", "dinner", "vegetarian"] }],
  });

  const inactive = { ...answers, group: false };
  expect(validateAnswers(nestedDefinition, inactive, false)).toEqual({ ok: true, value: inactive });
  expect(validateAnswers(nestedDefinition, inactive, true)).toEqual({
    ok: true,
    value: { group: false },
  });
});

it("bounds nested definition depth and multiplies item limits at each level", () => {
  const withField = (field: RepeatField) => ({
    formatVersion: 2,
    steps: [{ id: "booking", fields: [field] }],
  });

  const thirdLevel = { ...attendees, fields: [meals] };
  expect(validateDefinition(withField({ ...attendees, fields: [thirdLevel] })).ok).toBe(true);
  const fourthLevel = { ...attendees, fields: [thirdLevel] };
  expect(validateDefinition(withField({ ...attendees, fields: [fourthLevel] })).ok).toBe(false);

  const tooManySlots = { ...attendees, maxItems: 50, fields: [{ ...meals, maxItems: 11 }] };
  expect(validateDefinition(withField(tooManySlots)).ok).toBe(false);
});

it("bounds nested repeat structure even when the items hold no scalar values", () => {
  const emptyItems = Array.from({ length: 50 }, (_, index) => ({ id: String(index), values: {} }));
  const parents = Array.from({ length: 50 }, (_, index) => ({
    id: String(index),
    values: { first: emptyItems, second: emptyItems },
  }));

  expect(parseRepeatItems(parents, ["attendees"])).toEqual({
    ok: false,
    issues: [{ code: "too_many_items", path: ["attendees"] }],
  });
});

it("evaluates sibling conditions separately for each item and excludes hidden answers from sums", () => {
  const roster: RepeatField = {
    type: "repeat",
    id: "roster",
    label: "Roster",
    maxItems: 2,
    fields: [
      { type: "boolean", id: "paid", label: "Paid" },
      {
        type: "decimal",
        id: "cost",
        label: "Cost",
        precision: 10,
        scale: 2,
        visibleWhen: { field: "paid", equals: true },
        requiredWhen: { field: "paid", equals: true },
      },
      {
        type: "text",
        id: "receipt",
        label: "Receipt",
        visibleWhen: { op: "present", field: "cost" },
      },
    ],
  };
  const parsed = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "entry",
        fields: [
          roster,
          {
            type: "calculated_decimal",
            id: "total",
            label: "Total",
            precision: 10,
            scale: 2,
            formula: { op: "sum", group: "roster", field: "cost" },
          },
        ],
      },
    ],
  });
  if (!parsed.ok) throw new Error("Expected the conditional repeat definition to validate.");

  const paid = { id: "a", values: { paid: true, cost: "12.50" } };
  const free = { id: "b", values: { paid: false, cost: "99.00", receipt: "hidden" } };
  expect(
    getRepeatItemFields(roster, paid.values).map(({ id, required }) => ({ id, required })),
  ).toContainEqual({ id: "cost", required: true });
  expect(getRepeatItemFields(roster, free.values).map((field) => field.id)).toEqual(["paid"]);
  expect(validateAnswers(parsed.value, { roster: [paid, free] }, false)).toEqual({
    ok: true,
    value: { roster: [paid, free] },
  });
  expect(evaluateProgress(parsed.value, { roster: [paid, free] }).decimalCalculations).toEqual({
    total: "12.50",
  });
  expect(validateAnswers(parsed.value, { roster: [paid, free] }, true)).toEqual({
    ok: true,
    value: { roster: [paid, { id: "b", values: { paid: false } }], total: "12.50" },
  });
  expect(
    validateAnswers(parsed.value, { roster: [{ id: "a", values: { paid: true } }, free] }, true),
  ).toMatchObject({
    ok: false,
    issues: expect.arrayContaining([{ code: "required", path: ["roster", "a", "cost"] }]),
  });
});

it("rejects parent and forward references inside repeats", () => {
  for (const reference of ["parent", "later"]) {
    const check = validateDefinition({
      formatVersion: 2,
      steps: [
        {
          id: "intake",
          fields: [
            { type: "boolean", id: "parent", label: "Parent" },
            {
              type: "repeat",
              id: "rows",
              label: "Rows",
              maxItems: 2,
              fields: [
                {
                  type: "text",
                  id: "first",
                  label: "First",
                  visibleWhen: { field: reference, equals: true },
                },
                { type: "boolean", id: "later", label: "Later" },
              ],
            },
          ],
        },
      ],
    });
    expect(check.ok).toBe(false);
  }
});

it("rejects unknown repeat fields in progress and finalization with or without conditions", () => {
  for (const conditional of [false, true]) {
    const roster: RepeatField = {
      type: "repeat",
      id: "roster",
      label: "Roster",
      maxItems: 2,
      fields: [
        { type: "boolean", id: "paid", label: "Paid" },
        {
          type: "number",
          id: "cost",
          label: "Cost",
          ...(conditional && { visibleWhen: { field: "paid", equals: true } }),
        },
      ],
    };
    const parsed = validateDefinition({
      formatVersion: 2,
      steps: [{ id: "entry", fields: [roster] }],
    });
    if (!parsed.ok) throw new Error("Expected the fixture to validate.");

    const answers = { roster: [{ id: "a", values: { paid: false, cost: 9, typo: 10 } }] };
    expect(evaluateProgress(parsed.value, answers).complete).toBe(false);
    expect(validateAnswers(parsed.value, answers, true)).toEqual({
      ok: false,
      issues: [{ code: "unknown_field", path: ["roster", "a", "typo"] }],
    });
  }
});
