import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  getRepeatItemFields,
  requiresServerContext,
  validateAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition, RepeatField } from "../src/index.ts";

const market = {
  id: "market",
  type: "choice",
  label: "Market",
  options: [
    { id: "eu", label: "Europe" },
    { id: "us", label: "United States" },
  ],
} as const;

const region = {
  id: "region",
  type: "multi_choice",
  label: "Regions",
  options: [
    { id: "shared", label: "Shared" },
    { id: "north", label: "North", visibleWhen: { field: "market", equals: "eu" } },
    { id: "west", label: "West", visibleWhen: { field: "market", equals: "us" } },
  ],
} as const;

it("keeps stale selections in drafts without letting them drive the active route", () => {
  const definition: FlowDefinition = {
    formatVersion: 2,
    steps: [
      {
        id: "market",
        fields: [market, region],
        branches: [{ when: { field: "region", op: "includes", value: "north" }, to: "finish" }],
      },
      { id: "review", fields: [{ id: "details", type: "text", label: "Details" }] },
      { id: "finish", fields: [{ id: "notes", type: "text", label: "Notes" }] },
    ],
  };

  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected option conditions to publish.");

  const answers = { market: "us", region: ["shared", "north"] };
  expect(validateAnswers(parsed.value, answers, false)).toEqual({
    ok: true,
    value: { ...answers, region: ["north", "shared"] },
  });
  const progress = evaluateProgress(parsed.value, answers);
  expect(progress.steps.map((step) => step.id)).toEqual(["market", "review", "finish"]);
  expect(progress.steps[0]?.availableOptionIds).toEqual({ region: ["shared", "west"] });
  expect(progress.issues).toEqual([{ code: "invalid_choice", path: ["region"] }]);
  expect(validateFinalAnswers(parsed.value, answers)).toEqual({
    ok: false,
    issues: progress.issues,
  });

  const restored = { ...answers, market: "eu" };
  expect(evaluateProgress(parsed.value, restored).steps.map((step) => step.id)).toEqual([
    "market",
    "finish",
  ]);
  expect(validateFinalAnswers(parsed.value, restored).ok).toBe(true);
  expect(evaluateProgress(parsed.value, {}).steps[0]?.availableOptionIds).toEqual({
    region: ["shared"],
  });
});

it("resolves choices independently for each repeat item and reports stable item paths", () => {
  const guests: RepeatField = {
    id: "guests",
    type: "repeat",
    label: "Guests",
    maxItems: 4,
    fields: [market, region],
  };
  const definition: FlowDefinition = {
    formatVersion: 2,
    steps: [{ id: "booking", fields: [guests] }],
  };
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected repeat option conditions to publish.");

  const eu = { market: "eu", region: ["north"] };
  const us = { market: "us", region: ["north"] };
  const options = getRepeatItemFields(guests, us).find((field) => field.id === "region");
  expect(options?.type === "multi_choice" && options.options.map((option) => option.id)).toEqual([
    "shared",
    "west",
  ]);
  const answers = {
    guests: [
      { id: "alex", values: eu },
      { id: "sam", values: us },
    ],
  };
  const issues = [{ code: "invalid_choice", path: ["guests", "sam", "region"] }];
  expect(evaluateProgress(parsed.value, answers).issues).toEqual(issues);
  expect(validateFinalAnswers(parsed.value, answers)).toEqual({ ok: false, issues });
});

it("rejects forward references and keeps server-dependent options on the server preview path", () => {
  expect(validateDefinition({ formatVersion: 1, fields: [market, region] }).ok).toBe(false);
  expect(
    validateDefinition({
      formatVersion: 2,
      steps: [{ id: "details", fields: [region, market] }],
    }).ok,
  ).toBe(false);

  const definition: FlowDefinition = {
    formatVersion: 2,
    context: [{ id: "partner", type: "boolean", label: "Partner" }],
    steps: [
      {
        id: "details",
        fields: [
          {
            ...region,
            options: [
              { id: "shared", label: "Shared" },
              {
                id: "preferred",
                label: "Preferred",
                visibleWhen: { source: "context", field: "partner", equals: true },
              },
            ],
          },
        ],
      },
    ],
  };
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected server option conditions to publish.");

  expect(requiresServerContext(parsed.value)).toBe(true);
  const context = { partner: true };
  expect(
    evaluateProgress(parsed.value, {}, undefined, { context }).steps[0]?.availableOptionIds,
  ).toEqual({ region: ["shared", "preferred"] });
});
