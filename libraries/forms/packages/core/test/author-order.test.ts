import { expect, it } from "vite-plus/test";
import {
  evaluateProgress,
  moveDefinitionField,
  moveDefinitionLayoutNode,
  moveDefinitionStep,
  validateDefinition,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const routed = {
  formatVersion: 2,
  steps: [
    {
      id: "start",
      fields: [{ id: "skip", type: "boolean", label: "Skip details" }],
      branches: [{ when: { field: "skip", equals: true }, to: "finish" }],
    },
    {
      id: "details",
      fields: [{ id: "company", type: "text", label: "Company" }],
    },
    {
      id: "finish",
      fields: [{ id: "notes", type: "text", label: "Notes" }],
    },
  ],
} as const satisfies FlowDefinition;

it("moves steps by ID and revalidates branches and implicit fallthrough", () => {
  const moved = moveDefinitionStep(routed, { stepId: "details" });
  if (!moved.ok) throw new Error("Expected a valid step move.");

  expect(routed.steps.map(({ id }) => id)).toEqual(["start", "details", "finish"]);
  expect(moved.value.steps.map(({ id }) => id)).toEqual(["start", "finish", "details"]);
  expect(evaluateProgress(moved.value, { skip: false }).steps.map(({ id }) => id)).toEqual([
    "start",
    "finish",
    "details",
  ]);
  expect(moved.value.steps[0]?.branches?.[0]?.to).toBe("finish");

  expect(moveDefinitionStep(routed, { stepId: "finish", beforeStepId: "start" })).toMatchObject({
    ok: false,
    issues: [{ path: ["steps", "1", "branches", "0", "to"] }],
  });
  expect(moveDefinitionStep(routed, { stepId: "details", beforeStepId: "missing" })).toMatchObject({
    ok: false,
    issues: [{ path: ["beforeStepId"] }],
  });
});

it("reorders default and explicit display layouts without reordering evaluation", () => {
  const fields = [
    { id: "business", type: "boolean", label: "Business" },
    {
      id: "company",
      type: "text",
      label: "Company",
      visibleWhen: { field: "business", equals: true },
    },
  ] as const;
  const input = { formatVersion: 2, steps: [{ id: "contact", fields }] } as const;
  const display = moveDefinitionLayoutNode(input, {
    stepId: "contact",
    nodeIndex: 1,
    beforeIndex: 0,
  });
  if (!display.ok) throw new Error("Expected a valid layout reorder.");

  expect(display.value.steps[0]?.layout).toEqual([
    { type: "field", field: "company" },
    { type: "field", field: "business" },
  ]);
  const original = validateDefinition(input);
  if (!original.ok || original.value.formatVersion !== 2) {
    throw new Error("Expected a valid flow definition.");
  }
  expect(display.value.steps[0]?.fields).toEqual(original.value.steps[0]?.fields);
  expect(evaluateProgress(display.value, { business: true })).toEqual(
    evaluateProgress(input, { business: true }),
  );

  const heading = { type: "heading", text: "Contact details" } as const;
  const explicit = {
    ...input,
    steps: [
      {
        id: "contact",
        fields,
        layout: [
          heading,
          { type: "field", field: "business" },
          { type: "field", field: "company" },
        ],
      },
    ],
  };
  expect(moveDefinitionLayoutNode(explicit, { stepId: "contact", nodeIndex: 0 })).toMatchObject({
    ok: true,
    value: {
      steps: [
        {
          layout: [
            { type: "field", field: "business" },
            { type: "field", field: "company" },
            heading,
          ],
        },
      ],
    },
  });
  expect(moveDefinitionLayoutNode(input, { stepId: "contact", nodeIndex: 1.5 })).toMatchObject({
    ok: false,
    issues: [{ path: ["nodeIndex"] }],
  });
});

it("moves a nested field within its own repeat and rejects forward references", () => {
  const fields = [
    { id: "enabled", type: "boolean", label: "Enabled" },
    { id: "name", type: "text", label: "Name", visibleWhen: { field: "enabled", equals: true } },
    { id: "email", type: "email", label: "Email" },
  ] as const;
  const members = { id: "members", type: "repeat", label: "Members", maxItems: 2, fields } as const;
  const teams = {
    id: "teams",
    type: "repeat",
    label: "Teams",
    maxItems: 2,
    fields: [members],
  } as const;
  const input = { formatVersion: 2, steps: [{ id: "intake", fields: [teams] }] } as const;
  const target = { toStepId: "intake", repeatPath: ["teams", "members"] } as const;

  expect(
    moveDefinitionField(input, { ...target, fieldId: "email", beforeFieldId: "enabled" }),
  ).toMatchObject({
    ok: true,
    value: { steps: [{ fields: [{ fields: [{ fields: [fields[2], fields[0], fields[1]] }] }] }] },
  });
  expect(moveDefinitionField(input, { ...target, fieldId: "enabled" })).toMatchObject({
    ok: false,
    issues: [{ path: ["steps", "0", "fields", "0", "fields", "0", "fields", "0", "visibleWhen"] }],
  });
  expect(
    moveDefinitionField(input, { ...target, fieldId: "email", repeatPath: ["teams"] }),
  ).toMatchObject({
    ok: false,
    issues: [{ path: ["fieldId"] }],
  });
});
