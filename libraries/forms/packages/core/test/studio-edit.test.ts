import { expect, it } from "vite-plus/test";
import { applyStudioCommands, defineForm } from "../src/index.ts";

function rename(fieldId: string, id: string, groups: readonly string[] = []) {
  return { type: "field.rename", target: { stepId: "s", fieldId, groups }, id } as const;
}

const numbers = [
  { type: "number", id: "a", label: "A" },
  { type: "number", id: "b", label: "B" },
] as const;

it("rejects an occupied name before a later rename can silently change both operands", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          ...numbers,
          {
            type: "calculated",
            id: "x",
            label: "X",
            formula: {
              op: "subtract",
              left: { op: "field", field: "a" },
              right: { op: "field", field: "b" },
            },
          },
        ],
      },
    ],
  });
  expect(applyStudioCommands(form, [rename("a", "b"), rename("b", "c")])).toMatchObject({
    ok: false,
    issues: [{ path: ["commands", "0", "id"] }],
  });
  expect(applyStudioCommands(form, [rename("a", "c")])).toMatchObject({
    ok: true,
    value: {
      steps: [
        {
          fields: [
            { id: "c" },
            { id: "b" },
            { formula: { left: { field: "c" }, right: { field: "b" } } },
          ],
        },
      ],
    },
  });
});

it("reserves top-level names across steps and child names only within their repeat", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          { ...numbers[0] },
          { id: "rows", label: "Rows", type: "repeat", maxItems: 2, fields: numbers },
        ],
      },
      { id: "other", fields: [{ type: "text", id: "otherName", label: "Other" }] },
    ],
  });
  expect(
    applyStudioCommands(form, [rename("a", "otherName"), rename("otherName", "fresh")]).ok,
  ).toBe(false);
  expect(
    applyStudioCommands(form, [rename("a", "b", ["rows"]), rename("b", "fresh", ["rows"])]).ok,
  ).toBe(false);
  expect(applyStudioCommands(form, [rename("a", "otherName", ["rows"])]).ok).toBe(true);
});

it("renames every use of a shared condition without rewriting a different scope", () => {
  const when = { field: "yes", equals: true } as const;
  const yes = { type: "boolean", id: "yes", label: "Yes" } as const;
  const detail = { type: "text", id: "detail", label: "Detail", visibleWhen: when } as const;
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          yes,
          detail,
          { ...detail, id: "extra" },
          { type: "repeat", id: "rows", label: "Rows", maxItems: 2, fields: [yes, detail] },
        ],
      },
    ],
  });
  expect(applyStudioCommands(form, [rename("yes", "allow")])).toMatchObject({
    ok: true,
    value: {
      steps: [
        {
          fields: [
            { id: "allow" },
            { visibleWhen: { field: "allow" } },
            { visibleWhen: { field: "allow" } },
            { fields: [{ id: "yes" }, { visibleWhen: { field: "yes" } }] },
          ],
        },
      ],
    },
  });
  expect(when.field).toBe("yes");
  expect(yes.id).toBe("yes");
});

it("reserves private score names during top-level rename batches", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "s",
        fields: [
          ...numbers,
          { id: "rows", type: "repeat", label: "Rows", maxItems: 2, fields: numbers },
        ],
      },
    ],
    privateScores: [
      { id: "base", formula: { op: "value", value: 7 } },
      {
        id: "total",
        formula: {
          op: "add",
          left: { op: "field", field: "a" },
          right: { op: "field", field: "base" },
        },
      },
    ],
  });
  expect(
    applyStudioCommands(form, [rename("a", "base"), rename("base", "quantity")]),
  ).toMatchObject({
    ok: false,
    issues: [{ path: ["commands", "0", "id"] }],
  });
  expect(applyStudioCommands(form, [rename("a", "base", ["rows"])]).ok).toBe(true);
});

it("refuses ambiguous references before rewriting a batch with duplicate nested ids", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [{ id: "s", fields: [{ id: "yes", type: "boolean", label: "Yes" }] }],
  });
  const x = {
    id: "x",
    type: "text",
    label: "X",
    visibleWhen: { field: "yes", equals: true },
  } as const;
  expect(
    applyStudioCommands(form, [
      { type: "step.insert", step: { id: "extra", fields: [x, x] } },
      rename("yes", "allow"),
      { type: "step.remove", stepId: "extra" },
    ]),
  ).toMatchObject({ ok: false });
});
