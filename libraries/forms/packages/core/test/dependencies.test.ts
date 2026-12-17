import { expect, it } from "vite-plus/test";
import {
  copyDefinitionStep,
  inspectDefinitionDependencies,
  moveDefinitionField,
  renameDefinitionId,
  removeDefinitionNode,
  validateDefinition,
} from "../src/index.ts";
import type { FlowDefinition } from "../src/index.ts";

const definition = {
  formatVersion: 2,
  context: [
    {
      id: "region",
      type: "multi_choice",
      label: "Regions",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      defaultValue: ["b", "a"],
    },
  ],
  steps: [
    {
      id: "intake",
      fields: [
        { id: "enabled", type: "boolean", label: "Include all" },
        {
          id: "groups",
          type: "repeat",
          label: "Groups",
          maxItems: 2,
          fields: [
            { id: "enabled", type: "boolean", label: "Include group" },
            {
              id: "rows",
              type: "repeat",
              label: "Rows",
              maxItems: 2,
              fields: [
                { id: "enabled", type: "boolean", label: "Include row" },
                {
                  id: "amount",
                  type: "number",
                  label: "Amount",
                  visibleWhen: {
                    op: "compare_fields",
                    comparison: "eq",
                    left: { field: "enabled" },
                    right: { field: "enabled", source: "form" },
                  },
                },
              ],
              uniqueKeys: [{ id: "unique", fields: ["amount"] }],
            },
          ],
        },
        {
          id: "total",
          type: "calculated",
          label: "Total",
          formula: {
            op: "sum",
            group: ["groups", "rows"],
            field: "amount",
            where: {
              op: "all",
              conditions: [
                { field: "enabled", equals: true },
                { field: "enabled", source: "parent", equals: true },
                { op: "includes", field: "region", source: "context", value: "b" },
              ],
            },
          },
        },
        {
          id: "review",
          type: "choice",
          label: "Review",
          options: [
            { id: "yes", label: "Yes", visibleWhen: { op: "gt", field: "total", value: 0 } },
            { id: "no", label: "No" },
          ],
        },
      ],
      checks: [{ id: "valid", fieldId: "review", assert: { op: "present", field: "total" } }],
      layout: [
        { type: "field", field: "enabled" },
        { type: "field", field: "groups" },
        { type: "field", field: "total" },
        { type: "field", field: "review" },
      ],
      branches: [{ when: { field: "review", equals: "yes" }, to: "detail" }],
    },
    { id: "detail", fields: [{ id: "note", type: "text", label: "Note" }] },
  ],
  outcomes: [{ id: "in_scope", label: "In scope" }],
  defaultOutcome: "in_scope",
  privateScores: [
    { id: "points", formula: { op: "match", field: "review", equals: "yes" } },
    { id: "weighted", formula: { op: "field", field: "points" } },
  ],
  privateOutcomeRules: [{ when: { op: "present", field: "weighted" }, outcomeId: "in_scope" }],
} as const satisfies FlowDefinition;

it("resolves exact reference positions across nested scopes, option values and private scores", () => {
  const result = inspectDefinitionDependencies(definition);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));

  const paths = new Set(
    result.value.map(({ source, target }) => {
      return source.join("/") + " -> " + target.join("/");
    }),
  );

  const row = "steps/0/fields/1/fields/1";
  const formula = "steps/0/fields/2/formula";
  expect(paths).toEqual(
    new Set([
      "context/0/defaultValue -> context/0/options/0",
      "context/0/defaultValue -> context/0/options/1",
      `${row}/fields/1/visibleWhen/left/field -> ${row}/fields/0`,
      `${row}/fields/1/visibleWhen/right/field -> steps/0/fields/0`,
      `${row}/uniqueKeys/0/fields/0 -> ${row}/fields/1`,
      `${formula}/group/0 -> steps/0/fields/1`,
      `${formula}/group/1 -> ${row}`,
      `${formula}/field -> ${row}/fields/1`,
      `${formula}/where/conditions/0/field -> ${row}/fields/0`,
      `${formula}/where/conditions/1/field -> steps/0/fields/1/fields/0`,
      `${formula}/where/conditions/2/field -> context/0`,
      `${formula}/where/conditions/2/value -> context/0/options/1`,
      "steps/0/fields/3/options/0/visibleWhen/field -> steps/0/fields/2",
      "steps/0/checks/0/assert/field -> steps/0/fields/2",
      "steps/0/checks/0/fieldId -> steps/0/fields/3",
      "steps/0/layout/0/field -> steps/0/fields/0",
      "steps/0/layout/1/field -> steps/0/fields/1",
      "steps/0/layout/2/field -> steps/0/fields/2",
      "steps/0/layout/3/field -> steps/0/fields/3",
      "steps/0/branches/0/when/field -> steps/0/fields/3",
      "steps/0/branches/0/when/equals -> steps/0/fields/3/options/0",
      "steps/0/branches/0/to -> steps/1",
      "privateScores/0/formula/field -> steps/0/fields/3",
      "privateScores/0/formula/equals -> steps/0/fields/3/options/0",
      "privateScores/1/formula/field -> privateScores/0",
      "privateOutcomeRules/0/when/field -> privateScores/1",
      "privateOutcomeRules/0/outcomeId -> outcomes/0",
      "defaultOutcome -> outcomes/0",
    ]),
  );
});

it("returns the same diagnostics as definition validation for incomplete editor state", () => {
  const incomplete = { ...definition, defaultOutcome: "removed" };
  const result = inspectDefinitionDependencies(incomplete);

  expect(result.ok).toBe(false);
  expect(result).toEqual(validateDefinition(incomplete));
});

it("renames a nested field and rewrites its formula and uniqueness references only", () => {
  const rows = ["steps", "0", "fields", "1", "fields", "1"];
  const result = renameDefinitionId(definition, [...rows, "fields", "1"], "quantity");
  if (!result.ok) throw new Error(JSON.stringify(result.issues));

  expect(result.value.changedPaths).toEqual([
    [...rows, "fields", "1", "id"],
    [...rows, "uniqueKeys", "0", "fields", "0"],
    ["steps", "0", "fields", "2", "formula", "field"],
  ]);
  expect(result.value.definition).toMatchObject({
    steps: [
      {
        fields: [
          { id: "enabled" },
          {
            fields: [
              { id: "enabled" },
              {
                fields: [{ id: "enabled" }, { id: "quantity" }],
                uniqueKeys: [{ fields: ["quantity"] }],
              },
            ],
          },
          { formula: { field: "quantity", group: ["groups", "rows"] } },
          { id: "review" },
        ],
      },
      { id: "detail" },
    ],
  });
  expect(definition.steps[0].fields[1].fields[1].fields[1].id).toBe("amount");
});

it("renames a context option selected by a nested formula and a multi-choice default", () => {
  const result = renameDefinitionId(definition, ["context", "0", "options", "1"], "new-b");
  if (!result.ok) throw new Error(JSON.stringify(result.issues));

  expect(result.value.changedPaths).toEqual([
    ["context", "0", "options", "1", "id"],
    ["context", "0", "defaultValue"],
    ["steps", "0", "fields", "2", "formula", "where", "conditions", "2", "value"],
  ]);
  expect(result.value.definition).toMatchObject({
    context: [{ options: [{ id: "a" }, { id: "new-b" }], defaultValue: ["a", "new-b"] }],
    steps: [
      {
        fields: [
          {},
          {},
          { formula: { where: { conditions: [{}, {}, { field: "region", value: "new-b" }] } } },
          {},
        ],
      },
      {},
    ],
  });
});

it("rewrites routing, layout and private scoring references when their IDs change", () => {
  const changes = [
    {
      target: ["steps", "0", "fields", "3", "options", "0"],
      id: "approved",
      paths: [
        ["steps", "0", "branches", "0", "when", "equals"],
        ["privateScores", "0", "formula", "equals"],
      ],
    },
    {
      target: ["steps", "0", "fields", "3"],
      id: "decision",
      paths: [
        ["steps", "0", "checks", "0", "fieldId"],
        ["steps", "0", "layout", "3", "field"],
        ["steps", "0", "branches", "0", "when", "field"],
        ["privateScores", "0", "formula", "field"],
      ],
    },
    { target: ["steps", "1"], id: "details", paths: [["steps", "0", "branches", "0", "to"]] },
    {
      target: ["privateScores", "0"],
      id: "base_points",
      paths: [["privateScores", "1", "formula", "field"]],
    },
    {
      target: ["outcomes", "0"],
      id: "accepted",
      paths: [["defaultOutcome"], ["privateOutcomeRules", "0", "outcomeId"]],
    },
  ];
  let current: unknown = definition;
  for (const { target, id, paths } of changes) {
    const result = renameDefinitionId(current, target, id);
    if (!result.ok) throw new Error(JSON.stringify(result.issues));

    expect(result.value.changedPaths).toHaveLength(paths.length + 1);
    expect(result.value.changedPaths).toEqual(expect.arrayContaining(paths));
    current = result.value.definition;
  }
});

it("rejects duplicate IDs and invalid target paths, and renames flat definition fields", () => {
  expect(renameDefinitionId(definition, ["steps", "0", "fields", "3"], "total").ok).toBe(false);
  expect(renameDefinitionId(definition, ["steps", "00"], "new").ok).toBe(false);
  expect(renameDefinitionId(definition, ["steps", "0", "checks", "0"], "new").ok).toBe(false);

  const flat = { formatVersion: 1, fields: [{ id: "a", label: "A", type: "text" }] };
  expect(renameDefinitionId(flat, ["fields", "0"], "b")).toEqual({
    ok: true,
    value: {
      definition: { ...flat, fields: [{ ...flat.fields[0], id: "b", required: false }] },
      changedPaths: [["fields", "0", "id"]],
    },
  });
});

it("copies a step with its layout, nested rules, checks and external destinations", () => {
  const result = copyDefinitionStep(definition, {
    stepId: "intake",
    newStepId: "secondIntake",
    fieldIds: { enabled: "secondEnabled" },
  });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));

  expect(result.value.fieldIds).toEqual({
    enabled: "secondEnabled",
    groups: "groups_copy",
    total: "total_copy",
    review: "review_copy",
  });
  const steps = result.value.definition.steps;
  expect(steps.map((step) => step.id)).toEqual(["intake", "secondIntake", "detail"]);
  expect(steps[0]).toMatchObject(definition.steps[0]);
  expect(steps[1]).toMatchObject({
    fields: [
      { id: "secondEnabled" },
      {
        id: "groups_copy",
        fields: [
          { id: "enabled" },
          {
            id: "rows",
            fields: [
              { id: "enabled" },
              {
                id: "amount",
                visibleWhen: {
                  left: { field: "enabled" },
                  right: { field: "secondEnabled", source: "form" },
                },
              },
            ],
            uniqueKeys: [{ fields: ["amount"] }],
          },
        ],
      },
      {
        id: "total_copy",
        formula: {
          group: ["groups_copy", "rows"],
          field: "amount",
          where: {
            conditions: [
              { field: "enabled" },
              { field: "enabled", source: "parent" },
              { field: "region", source: "context", value: "b" },
            ],
          },
        },
      },
      {
        id: "review_copy",
        options: [{ id: "yes", visibleWhen: { field: "total_copy" } }, { id: "no" }],
      },
    ],
    checks: [{ fieldId: "review_copy", assert: { field: "total_copy" } }],
    layout: [
      { field: "secondEnabled" },
      { field: "groups_copy" },
      { field: "total_copy" },
      { field: "review_copy" },
    ],
    branches: [{ when: { field: "review_copy", equals: "yes" }, to: "detail" }],
  });
  expect(result.value.definition.privateScores).toEqual(definition.privateScores);
});

it("allocates bounded collision-free IDs and preserves references to earlier steps", () => {
  const longId = "x".repeat(64);
  const original = {
    formatVersion: 2,
    steps: [
      { id: "seed", fields: [{ id: "count_copy", type: "number", label: "Count" }] },
      {
        id: "source",
        fields: [
          { id: longId, type: "text", label: "Long ID" },
          {
            id: "count",
            type: "calculated",
            label: "Selected",
            formula: { op: "field", field: "count_copy" },
          },
        ],
      },
    ],
    privateScores: [{ id: "count_copy2", formula: { op: "value", value: 1 } }],
  } as const satisfies FlowDefinition;
  const result = copyDefinitionStep(original, { stepId: "source", newStepId: "copy" });
  if (!result.ok) throw new Error(JSON.stringify(result.issues));

  expect(result.value.fieldIds).toEqual({
    [longId]: "x".repeat(59) + "_copy",
    count: "count_copy3",
  });
  expect(result.value.definition.steps[2]?.fields[1]).toMatchObject({
    id: "count_copy3",
    formula: { op: "field", field: "count_copy" },
  });
  expect(
    copyDefinitionStep(original, {
      stepId: "source",
      newStepId: "copy",
      fieldIds: { count: "count_copy2" },
    }),
  ).toMatchObject({ ok: false, issues: [{ path: ["fieldIds", "count"] }] });
  expect(copyDefinitionStep(original, { stepId: "source", newStepId: "seed" }).ok).toBe(false);
});

it("lists surviving dependencies on the descendants of a removed group", () => {
  const result = removeDefinitionNode(definition, ["steps", "0", "fields", "1"]);
  if (!result.ok || result.value.kind !== "referenced") {
    throw new Error("Expected a repeat group still used by the formula.");
  }
  const sources = result.value.dependencies.map(({ source }) => source.join("/"));

  expect(sources).toEqual([
    "steps/0/fields/2/formula/group/0",
    "steps/0/fields/2/formula/group/1",
    "steps/0/fields/2/formula/field",
    "steps/0/fields/2/formula/where/conditions/0/field",
    "steps/0/fields/2/formula/where/conditions/1/field",
  ]);
});

it("preserves content and other field placements when removing an unreferenced field", () => {
  const original = {
    formatVersion: 2,
    steps: [
      {
        id: "contact",
        fields: [
          { id: "email", type: "email", label: "Email" },
          { id: "note", type: "text", label: "Note" },
        ],
        layout: [
          { type: "heading", text: "Contact" },
          { type: "field", field: "email" },
          { type: "field", field: "note" },
        ],
      },
    ],
  } as const satisfies FlowDefinition;
  const removed = removeDefinitionNode(original, ["steps", "0", "fields", "1"]);
  if (!removed.ok || removed.value.kind !== "removed") {
    throw new Error("Expected an unreferenced field to be removed.");
  }

  expect(removed.value.definition).toMatchObject({
    steps: [
      {
        fields: [{ id: "email" }],
        layout: [
          { type: "heading", text: "Contact" },
          { type: "field", field: "email" },
        ],
      },
    ],
  });
  expect(original.steps[0].fields).toHaveLength(2);

  const contentOnly = removeDefinitionNode(removed.value.definition, ["steps", "0", "fields", "0"]);
  expect(contentOnly).toMatchObject({
    ok: true,
    value: {
      kind: "removed",
      definition: { steps: [{ fields: [], layout: [{ type: "heading", text: "Contact" }] }] },
    },
  });
});

it("refuses to remove a targeted step, a referenced option, or the last flat field", () => {
  expect(removeDefinitionNode(definition, ["steps", "1"])).toEqual({
    ok: true,
    value: {
      kind: "referenced",
      dependencies: [{ source: ["steps", "0", "branches", "0", "to"], target: ["steps", "1"] }],
    },
  });

  expect(removeDefinitionNode(definition, ["context", "0", "options", "1"])).toMatchObject({
    ok: true,
    value: {
      kind: "referenced",
      dependencies: [
        { source: ["context", "0", "defaultValue"] },
        { source: ["steps", "0", "fields", "2", "formula", "where", "conditions", "2", "value"] },
      ],
    },
  });
  const flat = { formatVersion: 1, fields: [{ id: "note", label: "Note", type: "text" }] };
  expect(removeDefinitionNode(flat, ["fields", "0"]).ok).toBe(false);
});

it("moves a field and its layout placement while leaving the authored input unchanged", () => {
  const original = {
    formatVersion: 2,
    steps: [
      {
        id: "first",
        fields: [{ id: "contact", label: "Contact", type: "text" }],
        layout: [
          { type: "heading", text: "Contact details" },
          { type: "field", field: "contact" },
        ],
      },
      {
        id: "second",
        fields: [{ id: "note", label: "Note", type: "text" }],
        layout: [
          { type: "paragraph", text: "Add notes" },
          { type: "field", field: "note" },
        ],
      },
    ],
  } as const satisfies FlowDefinition;

  const moved = moveDefinitionField(original, {
    fieldId: "contact",
    toStepId: "second",
    beforeFieldId: "note",
  });
  expect(moved).toMatchObject({
    ok: true,
    value: {
      steps: [
        { fields: [], layout: [{ type: "heading", text: "Contact details" }] },
        {
          fields: [{ id: "contact" }, { id: "note" }],
          layout: [
            { type: "paragraph", text: "Add notes" },
            { type: "field", field: "contact" },
            { type: "field", field: "note" },
          ],
        },
      ],
    },
  });
  expect(original.steps[0].fields).toHaveLength(1);
  if (!moved.ok) throw new Error(JSON.stringify(moved.issues));

  const reordered = moveDefinitionField(moved.value, { fieldId: "contact", toStepId: "second" });
  expect(reordered).toMatchObject({
    ok: true,
    value: { steps: [{}, { fields: [{ id: "note" }, { id: "contact" }] }] },
  });
});

it("rejects moving a field beyond rules that depend on it", () => {
  const result = moveDefinitionField(definition, {
    fieldId: "total",
    toStepId: "detail",
  });

  expect(result).toMatchObject({
    ok: false,
    issues: [{ path: ["steps", "0", "fields", "2", "options", "0", "visibleWhen"] }],
  });
});
