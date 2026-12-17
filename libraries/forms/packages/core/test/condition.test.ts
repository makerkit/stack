import { expect, it } from "vite-plus/test";
import { evaluateProgress, validateAnswers, validateDefinition } from "../src/index.ts";
import type { Condition, FlowDefinition } from "../src/index.ts";

const flow: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "start",
      fields: [
        {
          id: "region",
          type: "choice",
          label: "Region",
          options: [
            { id: "eu", label: "Europe" },
            { id: "uk", label: "United Kingdom" },
          ],
        },
        { id: "team", type: "boolean", label: "Team account" },
        {
          id: "size",
          type: "number",
          label: "Team size",
          visibleWhen: { field: "team", equals: true },
        },
        {
          id: "contact",
          type: "text",
          label: "Contact",
          requiredWhen: {
            op: "any",
            conditions: [
              { op: "gte", field: "size", value: 100 },
              { field: "region", equals: "uk" },
            ],
          },
        },
      ],
      branches: [
        {
          when: {
            op: "all",
            conditions: [
              { op: "in", field: "region", values: ["eu", "uk"] },
              { op: "not", condition: { op: "lt", field: "size", value: 10 } },
            ],
          },
          to: "team-review",
        },
      ],
    },
    {
      id: "manual",
      fields: [
        {
          id: "details",
          type: "text",
          label: "Details",
          visibleWhen: { op: "not", condition: { op: "present", field: "size" } },
        },
      ],
      branches: [{ when: { op: "not", condition: { op: "present", field: "size" } }, to: null }],
    },
    { id: "team-review", fields: [{ id: "message", type: "text", label: "Message" }] },
  ],
};

it("uses compound conditions for routing, visibility, and requiredness", () => {
  const parsed = validateDefinition(flow);
  if (!parsed.ok) throw new Error("Expected the test definition to validate.");

  const large = { region: "eu", team: true, size: 100 };
  expect(evaluateProgress(parsed.value, large).steps.map((step) => step.id)).toEqual([
    "start",
    "team-review",
  ]);
  expect(validateAnswers(parsed.value, large, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["contact"] }],
  });

  const skipped = { ...large, team: false };
  expect(evaluateProgress(parsed.value, skipped).steps.at(-1)).toEqual({
    id: "manual",
    fieldIds: ["details"],
    requiredFieldIds: [],
    complete: true,
  });
  expect(validateAnswers(parsed.value, skipped, true)).toEqual({
    ok: true,
    value: { region: "eu", team: false },
  });
  expect(validateAnswers(parsed.value, { region: "uk" }, true)).toEqual({
    ok: false,
    issues: [{ code: "required", path: ["contact"] }],
  });
});

it("rejects wrong operand types, forward references and oversized conditions", () => {
  const start = flow.steps[0];
  if (!start) throw new Error("Missing test step.");

  let tooDeep: Condition = { op: "present", field: "region" };
  for (let depth = 0; depth < 6; depth += 1) tooDeep = { op: "not", condition: tooDeep };

  const invalid = [
    { op: "in", field: "region", values: ["us"] },
    { op: "gt", field: "region", value: 5 },
    { op: "not", condition: { op: "present", field: "details" } },
    { op: "any", conditions: [] },
    { op: "in", field: "region", values: ["eu"], extra: true },
    tooDeep,
  ];
  for (const when of invalid) {
    const steps = [{ ...start, branches: [{ when, to: null }] }, ...flow.steps.slice(1)];
    expect(validateDefinition({ ...flow, steps }).ok).toBe(false);
  }
});

it("shares the operand text budget across rules and preserves legacy equality limits", () => {
  const text = "x".repeat(4_096);
  const source = { id: "source", type: "text", label: "Source" };
  const target = { id: "target", type: "text", label: "Target" };
  const validate = (fields: readonly unknown[]) =>
    validateDefinition({
      formatVersion: 2,
      steps: [{ id: "input", fields: [source, ...fields] }],
    });
  const membership = (size: number) => ({
    op: "in",
    field: "source",
    values: Array.from({ length: size }, () => text),
  });

  expect(validate([{ ...target, visibleWhen: membership(16) }]).ok).toBe(true);
  expect(validate([{ ...target, visibleWhen: membership(17) }]).ok).toBe(false);
  expect(
    validate([
      { ...target, visibleWhen: membership(9) },
      { ...target, id: "other", visibleWhen: membership(8) },
    ]).ok,
  ).toBe(false);

  const legacy = Array.from({ length: 20 }, (_, index) => ({
    ...target,
    id: `target${index}`,
    visibleWhen: { field: "source", equals: text },
  }));
  expect(validate(legacy).ok).toBe(true);
});
