import { expect, it } from "vite-plus/test";
import { validateDefinition } from "../src/index.ts";

const show = { field: "show", equals: true };
const missing = { field: "missing", equals: true };
const toggle = { id: "show", label: "Show details", type: "boolean" };
const detail = { id: "detail", label: "Details", type: "text" };
const contact = { id: "contact", fields: [toggle] };
const start = ["steps", "0"];
const secondField = [...start, "fields", "1"];

function validateSteps(first: unknown) {
  return validateDefinition({ formatVersion: 2, steps: [first] });
}

it("locates an invalid branch predicate or destination in the submitted rule list", () => {
  expect(validateSteps({ ...contact, branches: [{ when: missing, to: null }] })).toEqual({
    ok: false,
    issues: [
      {
        code: "invalid",
        path: [...start, "branches", "0", "when"],
        reason: "unknown_field_reference",
      },
    ],
  });

  expect(
    validateSteps({
      ...contact,
      branches: [
        { when: show, to: null },
        { when: show, to: "contact" },
      ],
    }),
  ).toEqual({
    ok: false,
    issues: [{ code: "invalid", path: [...start, "branches", "1", "to"] }],
  });
});

it.each(["visibleWhen", "requiredWhen"] as const)(
  "locates a rejected %s rule on the field that owns it",
  (rule) => {
    expect(validateSteps({ ...contact, fields: [toggle, { ...detail, [rule]: missing }] })).toEqual(
      {
        ok: false,
        issues: [
          { code: "invalid", path: [...secondField, rule], reason: "unknown_field_reference" },
        ],
      },
    );
  },
);

const group = { id: "guests", type: "repeat", label: "Guests", maxItems: 2 };
const nested = { ...group, id: "preferences", label: "Preferences" };
const selection = {
  id: "arrival",
  type: "choice",
  label: "Arrival",
  options: [
    { id: "early", label: "Early" },
    { id: "late", label: "Late", visibleWhen: missing },
  ],
};
const nestedGroupPath = [...secondField, "fields", "0"];
const nestedFieldPath = [...nestedGroupPath, "fields", "0"];

it("locates a conditional option inside two levels of repeating fields", () => {
  expect(
    validateSteps({
      ...contact,
      fields: [toggle, { ...group, fields: [{ ...nested, fields: [selection] }] }],
    }),
  ).toEqual({
    ok: false,
    issues: [
      {
        code: "invalid",
        path: [...nestedFieldPath, "options", "1", "visibleWhen"],
        reason: "unknown_field_reference",
      },
    ],
  });
});

it("locates invalid repeat bounds and duplicate field IDs within their own scope", () => {
  expect(
    validateSteps({
      ...contact,
      fields: [toggle, { ...group, fields: [{ ...nested, maxItems: 0, fields: [detail] }] }],
    }),
  ).toEqual({
    ok: false,
    issues: [{ code: "invalid", path: [...nestedGroupPath, "maxItems"] }],
  });

  expect(
    validateSteps({
      ...contact,
      fields: [toggle, { ...group, fields: [{ ...nested, fields: [detail, detail] }] }],
    }),
  ).toEqual({
    ok: false,
    issues: [{ code: "duplicate", path: [...nestedGroupPath, "fields", "1", "id"] }],
  });
});
