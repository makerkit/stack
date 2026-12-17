import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  projectRespondentDefinition,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const definition: FlowDefinition = {
  formatVersion: 2,
  outcomes: [
    { id: "review", label: "Review" },
    { id: "call", label: "Schedule a call" },
  ],
  defaultOutcome: "review",
  steps: [
    {
      id: "start",
      fields: [{ id: "business", type: "boolean", label: "Business", required: true }],
      branches: [{ when: { field: "business", equals: true }, to: { outcome: "call" } }],
    },
    { id: "details", fields: [{ id: "notes", type: "text", label: "Notes", required: true }] },
  ],
  privateScores: [{ id: "internal", formula: { op: "value", value: 42 } }],
};

it("shows a named outcome only on complete paths and retains the default for fallthrough", () => {
  const parsed = validateDefinition(definition);
  if (!parsed.ok) throw new Error("Expected outcome definition to validate.");

  expect(evaluateProgress(parsed.value, {})).not.toHaveProperty("outcomeId");
  expect(evaluateProgress(parsed.value, { business: false })).not.toHaveProperty("outcomeId");
  expect(evaluateProgress(parsed.value, { business: true })).toMatchObject({
    complete: true,
    outcomeId: "call",
  });
  expect(validateFinalAnswers(parsed.value, { business: true, notes: "Inactive" })).toEqual({
    ok: true,
    value: { answers: { business: true }, outcomeId: "call" },
  });
  expect(validateFinalAnswers(parsed.value, { business: false, notes: "Interested" })).toEqual({
    ok: true,
    value: { answers: { business: false, notes: "Interested" }, outcomeId: "review" },
  });

  const projected = projectRespondentDefinition(parsed.value);
  expect(projected).toMatchObject({ outcomes: definition.outcomes, defaultOutcome: "review" });
  expect(projected).not.toHaveProperty("privateScores");
});

it("rejects unknown, duplicate, or malformed outcome declarations", () => {
  expect(validateDefinition({ ...definition, defaultOutcome: "unknown" }).ok).toBe(false);
  expect(
    validateDefinition({
      ...definition,
      outcomes: [
        { id: "review", label: "One" },
        { id: "review", label: "Two" },
      ],
    }).ok,
  ).toBe(false);
  const step = definition.steps[0];
  if (!step) throw new Error("Expected the fixture to have a step.");
  for (const to of [{ outcome: "unknown" }, { outcome: "call", extra: true }]) {
    expect(
      validateDefinition({
        ...definition,
        steps: [{ ...step, branches: [{ when: { field: "business", equals: true }, to }] }],
      }).ok,
    ).toBe(false);
  }
});
