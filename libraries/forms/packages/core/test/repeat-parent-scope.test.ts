import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  getRepeatItemFields,
  validateCheckpointAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition, RepeatField } from "../src/index.ts";

const hasPermit = { source: "parent", field: "permitLimit", op: "present" } as const;

const visits = {
  id: "visits",
  label: "Visits",
  type: "repeat",
  maxItems: 2,
  fields: [
    {
      id: "cost",
      label: "Cost",
      type: "decimal",
      precision: 8,
      scale: 2,
      visibleWhen: hasPermit,
      requiredWhen: hasPermit,
    },
  ],
  checks: [
    {
      id: "within_permit_limit",
      fieldId: "cost",
      assert: {
        op: "compare_fields",
        comparison: "lte",
        left: { field: "cost" },
        right: { source: "parent", field: "permitLimit" },
      },
    },
  ],
} as const satisfies RepeatField;

const stays = {
  id: "stays",
  label: "Stays",
  type: "repeat",
  maxItems: 2,
  fields: [
    {
      id: "permitLimit",
      label: "Permit limit",
      type: "decimal",
      precision: 8,
      scale: 3,
      visibleWhen: { source: "parent", field: "international", equals: true },
    },
    visits,
  ],
} as const satisfies RepeatField;

const trips = {
  id: "trips",
  label: "Trips",
  type: "repeat",
  maxItems: 2,
  fields: [{ id: "international", label: "International", type: "boolean" }, stays],
} as const satisfies RepeatField;

function itinerary(group: RepeatField): FlowDefinition {
  return {
    formatVersion: 2,
    steps: [{ id: "itinerary", checkpoint: true, fields: [group] }],
  };
}

function trip(id: string, international: boolean, cost: string) {
  return {
    id,
    values: {
      international,
      stays: [
        {
          id: "stay",
          values: { permitLimit: "10.005", visits: [{ id: "visit", values: { cost } }] },
        },
      ],
    },
  };
}

it("resolves parent rules through three levels without mixing siblings or hidden answers", () => {
  const parsed = validateDefinition(itinerary(trips));
  if (!parsed.ok) throw new Error("Expected the parent-scoped rules to validate.");

  const answers = { trips: [trip("overseas", true, "10.01"), trip("local", false, "10.01")] };
  const progress = evaluateProgress(parsed.value, answers);
  expect(progress.steps[0]?.repeatItems).toContainEqual({
    path: ["trips", "overseas", "stays", "stay", "visits", "visit"],
    fieldIds: ["cost"],
    requiredFieldIds: ["cost"],
  });
  expect(progress.steps[0]?.repeatItems).toContainEqual({
    path: ["trips", "local", "stays", "stay", "visits", "visit"],
    fieldIds: [],
    requiredFieldIds: [],
  });
  const issues = [
    {
      code: "check_failed",
      path: ["trips", "overseas", "stays", "stay", "visits", "visit", "cost"],
      checkId: "within_permit_limit",
    },
  ];
  expect(progress.issues).toEqual(issues);
  expect(validateCheckpointAnswers(parsed.value, "itinerary", answers)).toEqual({
    ok: false,
    issues,
  });
  expect(validateFinalAnswers(parsed.value, answers)).toEqual({ ok: false, issues });

  const local = {
    id: "local",
    values: {
      international: false,
      stays: [{ id: "stay", values: { visits: [{ id: "visit", values: {} }] } }],
    },
  };
  expect(
    validateFinalAnswers(parsed.value, {
      trips: [trip("overseas", true, "10.00"), trip("local", false, "10.01")],
    }),
  ).toEqual({
    ok: true,
    value: { answers: { trips: [trip("overseas", true, "10.00"), local] } },
  });

  const ancestorAnswers = [
    { group: trips, answers: { international: true } },
    { group: stays, answers: { permitLimit: "10.005" } },
  ];
  expect(
    getRepeatItemFields(visits, {}, { definition: parsed.value, ancestors: ancestorAnswers }),
  ).toMatchObject([{ id: "cost", required: true }]);
});

it("rejects parent references to later fields and to grandparents", () => {
  const laterParent = { ...stays, fields: [visits, stays.fields[0]] } satisfies RepeatField;
  const outer = { ...trips, fields: [trips.fields[0], laterParent] } satisfies RepeatField;
  expect(validateDefinition(itinerary(outer)).ok).toBe(false);

  const grandparent = {
    ...visits,
    fields: [
      {
        ...visits.fields[0],
        visibleWhen: { source: "parent", field: "international", equals: true },
      },
    ],
  } satisfies RepeatField;
  const inner = { ...stays, fields: [stays.fields[0], grandparent] } satisfies RepeatField;
  expect(validateDefinition(itinerary({ ...trips, fields: [trips.fields[0], inner] })).ok).toBe(
    false,
  );
  expect(validateDefinition(itinerary(stays)).ok).toBe(false);
});
