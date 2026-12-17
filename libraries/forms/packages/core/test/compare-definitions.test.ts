import { expect, it } from "vite-plus/test";
import { compareDefinitions } from "../src/index.ts";
import type { DefinitionChange, FlowDefinition } from "../src/index.ts";

const name = { id: "name", type: "text", label: "Name" } as const;
const email = { id: "email", type: "email", label: "Email" } as const;
const note = { id: "note", type: "text", label: "Note" } as const;

function changes(before: unknown, after: unknown): readonly DefinitionChange[] {
  const comparison = compareDefinitions(before, after);
  if (!comparison.ok) throw new Error(JSON.stringify(comparison.issues));
  return comparison.value;
}

it("reports a field transferred to a different step without flagging shifted siblings or nested rows", () => {
  const contacts = {
    id: "contacts",
    type: "repeat",
    label: "Contacts",
    maxItems: 2,
    fields: [name, email],
  } as const;
  const before = {
    formatVersion: 2,
    steps: [
      { id: "one", fields: [contacts, name] },
      { id: "two", fields: [email] },
    ],
  } as const satisfies FlowDefinition;
  const after = {
    ...before,
    steps: [
      { id: "one", fields: [note, name] },
      { id: "two", fields: [email, contacts] },
    ],
  } as const satisfies FlowDefinition;

  expect(changes(before, after)).toEqual([
    {
      kind: "changed",
      before: { kind: "field", id: "contacts", path: ["steps", "0", "fields", "0"] },
      after: { kind: "field", id: "contacts", path: ["steps", "1", "fields", "1"] },
      moved: true,
      properties: [],
    },
    {
      kind: "added",
      after: { kind: "field", id: "note", path: ["steps", "0", "fields", "0"] },
    },
  ]);
});

it("separates option order and content changes from conditions on the enclosing field", () => {
  const before = {
    formatVersion: 2,
    steps: [
      {
        id: "contact",
        fields: [
          name,
          {
            id: "plan",
            type: "choice",
            label: "Plan",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        ],
      },
    ],
  } as const satisfies FlowDefinition;
  const field = before.steps[0].fields[1];
  const after = {
    ...before,
    steps: [
      {
        id: "contact",
        fields: [
          name,
          {
            ...field,
            requiredWhen: { op: "present", field: "name" },
            options: [{ ...field.options[1], label: "Enterprise" }, field.options[0]],
          },
        ],
      },
    ],
  } as const satisfies FlowDefinition;

  expect(changes(before, after)).toMatchObject([
    {
      kind: "changed",
      after: { id: "plan", kind: "field" },
      moved: false,
      properties: ["requiredWhen"],
    },
    { kind: "changed", after: { id: "a", kind: "option" }, moved: true, properties: [] },
    { kind: "changed", after: { id: "b", kind: "option" }, moved: true, properties: ["label"] },
  ]);
});

it("compares anonymous routing rules on the owning node and reports removed IDs", () => {
  const before = {
    formatVersion: 2,
    steps: [{ id: "contact", fields: [name, email] }],
  } as const satisfies FlowDefinition;
  const after = {
    ...before,
    steps: [
      {
        id: "contact",
        fields: [name],
        branches: [{ when: { op: "present", field: "name" }, to: null }],
      },
    ],
  } as const satisfies FlowDefinition;

  expect(changes(before, after)).toMatchObject([
    {
      kind: "changed",
      after: { id: "contact", kind: "step" },
      moved: false,
      properties: ["branches"],
    },
    { kind: "removed", before: { id: "email", kind: "field" } },
  ]);
});

it("ignores object key order and equivalent normalized values and identifies invalid inputs", () => {
  const base = { formatVersion: 1, fields: [name] };
  const equivalent = {
    fields: [{ required: false, label: "Name", type: "text", id: "name" }],
    formatVersion: 1,
  };
  expect(changes(base, equivalent)).toEqual([]);
  expect(compareDefinitions(null, null)).toEqual({
    ok: false,
    issues: [
      { code: "invalid", path: ["before"] },
      { code: "invalid", path: ["after"] },
    ],
  });
});
