import type { FlowDefinition, Step } from "@makerkit/forms";
import { expect, it } from "vite-plus/test";
import { projectFormStep } from "../src/index.ts";
import type { FormRenderField, FormRenderNode } from "../src/index.ts";

function fields(nodes: readonly FormRenderNode[]): FormRenderField[] {
  return nodes.filter((node): node is FormRenderField => node.type === "field");
}

it("projects authored display order, active fields, and resolved values", () => {
  const step = {
    id: "invoice",
    fields: [
      { id: "units", type: "number", label: "Units" },
      { id: "private_note", type: "text", label: "Note" },
      { id: "total", type: "calculated", label: "Total", formula: { op: "field", field: "units" } },
    ],
    layout: [
      { type: "heading", text: "Invoice" },
      { type: "field", field: "total" },
      { type: "field", field: "private_note" },
      { type: "field", field: "units" },
    ],
  } as const satisfies Step;

  const nodes = projectFormStep({
    definition: { formatVersion: 2, steps: [step] },
    step: {
      id: step.id,
      fieldIds: ["units", "total"],
      requiredFieldIds: ["units"],
      complete: true,
    },
    answers: { units: 2, private_note: "Inactive", total: 999 },
    calculations: { total: 2 },
  });

  expect(nodes).toMatchObject([
    { type: "heading", text: "Invoice" },
    { type: "field", path: ["total"], required: false, value: 2 },
    { type: "field", path: ["units"], required: true, value: 2 },
  ]);
});

it("applies choices and visibility per stable row and uses safe defaults for new rows", () => {
  const definition = {
    formatVersion: 2,
    steps: [
      {
        id: "team",
        fields: [
          {
            id: "teams",
            type: "repeat",
            label: "Teams",
            maxItems: 2,
            fields: [
              {
                id: "members",
                type: "repeat",
                label: "Members",
                maxItems: 2,
                fields: [
                  { id: "eligible", type: "boolean", label: "Eligible for lead" },
                  {
                    id: "role",
                    type: "choice",
                    label: "Role",
                    options: [
                      { id: "member", label: "Member" },
                      {
                        id: "lead",
                        label: "Lead",
                        visibleWhen: { field: "eligible", equals: true },
                      },
                    ],
                  },
                  {
                    id: "note",
                    type: "text",
                    label: "Note",
                    visibleWhen: { field: "eligible", equals: true },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  } as const satisfies FlowDefinition;
  const nodes = projectFormStep({
    definition,
    step: {
      id: "team",
      complete: false,
      fieldIds: ["teams"],
      requiredFieldIds: [],
      repeatItems: [
        { path: ["teams", "engineering"], fieldIds: ["members"], requiredFieldIds: [] },
        {
          path: ["teams", "engineering", "members", "alex"],
          fieldIds: ["eligible", "role", "note"],
          requiredFieldIds: ["role"],
          availableOptionIds: { role: ["lead", "member"] },
        },
      ],
    },
    answers: {
      teams: [
        {
          id: "engineering",
          values: {
            members: [
              { id: "alex", values: { eligible: true, role: "lead" } },
              { id: "sam", values: { note: "Inactive" } },
            ],
          },
        },
      ],
    },
  });

  const teams = fields(nodes)[0];
  const members = teams?.rows?.[0]?.fields[0];
  expect(teams?.value).toBeUndefined();
  expect(members?.rows?.map((row) => row.id)).toEqual(["alex", "sam"]);
  expect(members?.rows?.[0]?.fields[1]).toMatchObject({
    path: ["teams", "engineering", "members", "alex", "role"],
    required: true,
    options: [{ id: "member" }, { id: "lead" }],
    value: "lead",
  });
  const newFields = members?.rows?.[1]?.fields;
  expect(newFields?.map(({ field }) => field.id)).toEqual(["eligible", "role"]);
  expect(newFields?.[1]).toMatchObject({ required: false, options: [{ id: "member" }] });
  expect(JSON.stringify(nodes)).not.toContain("Inactive");
});

it("keeps derived values scoped to their row even with matching root ids", () => {
  const step = {
    id: "step",
    fields: [
      {
        id: "rows",
        type: "repeat",
        label: "Rows",
        maxItems: 4,
        fields: [
          { id: "total", type: "calculated", label: "Total", formula: { op: "value", value: 1 } },
        ],
      },
    ],
  } as const;
  const nodes = projectFormStep({
    definition: { formatVersion: 2, steps: [step] },
    step: {
      id: "step",
      complete: true,
      fieldIds: ["rows"],
      requiredFieldIds: [],
      repeatItems: [
        {
          path: ["rows", "a"],
          fieldIds: ["total"],
          requiredFieldIds: [],
          calculations: { total: 1 },
        },
      ],
    },
    answers: {
      rows: [
        { id: "a", values: {} },
        { id: "b", values: {} },
      ],
    },
    calculations: { total: 9 },
  });
  const rows = fields(nodes)[0]?.rows;
  expect(rows?.[0]?.fields[0]?.value).toBe(1);
  expect(rows?.[1]?.fields[0]?.value).toBeUndefined();
});
