import { expect, it } from "vite-plus/test";
import {
  createCustomFields,
  formatIssue,
  validateAnswers,
  validateDefinition,
} from "../src/index.ts";
import type { CustomFieldExtension, FlowDefinition, Issue } from "../src/index.ts";

function issuesOf(result: { readonly ok: boolean; readonly issues?: readonly Issue[] }) {
  return result.ok ? [] : (result.issues ?? []);
}

it("explains a one-option choice in a flat definition", () => {
  const result = validateDefinition({
    formatVersion: 1,
    fields: [
      { id: "plan", label: "Plan", type: "choice", options: [{ id: "free", label: "Free" }] },
    ],
  });

  expect(issuesOf(result)).toEqual([
    { code: "invalid", path: ["fields", "0"], reason: "too_few_options" },
  ]);
});

it("explains a one-option choice in a step", () => {
  const result = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "plan",
        fields: [
          { id: "plan", label: "Plan", type: "choice", options: [{ id: "free", label: "Free" }] },
        ],
      },
    ],
  });

  expect(issuesOf(result)).toEqual([
    {
      code: "invalid",
      path: ["steps", "0", "fields", "0", "options"],
      reason: "too_few_options",
    },
  ]);
});

it("explains a condition on an unknown field", () => {
  const result = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "address",
        fields: [
          { type: "text", id: "country", label: "Country" },
          {
            type: "text",
            id: "state",
            label: "State",
            visibleWhen: { op: "all", conditions: [{ field: "countryy", equals: "US" }] },
          },
        ],
      },
    ],
  });

  expect(issuesOf(result)).toEqual([
    {
      code: "invalid",
      path: ["steps", "0", "fields", "1", "visibleWhen"],
      reason: "unknown_field_reference",
    },
  ]);
});

it("leaves the reason out when a condition on a known field is malformed", () => {
  const result = validateDefinition({
    formatVersion: 2,
    steps: [
      {
        id: "address",
        fields: [
          { type: "text", id: "country", label: "Country" },
          { type: "text", id: "state", label: "State", visibleWhen: { field: "country", gt: 1 } },
        ],
      },
    ],
  });

  expect(issuesOf(result)).toEqual([
    { code: "invalid", path: ["steps", "0", "fields", "1", "visibleWhen"] },
  ]);
});

const definition: FlowDefinition = {
  formatVersion: 2,
  steps: [
    {
      id: "contact",
      fields: [
        {
          type: "custom",
          id: "postcode",
          label: "Postcode",
          extension: "postcode",
          version: 1,
          config: "any",
        },
      ],
    },
  ],
};

function postcodeRefusing(reason: string): CustomFieldExtension {
  return {
    id: "postcode",
    version: 1,
    validateConfig: (config) => config === "any",
    normalize: () => ({ ok: false, reason }),
  };
}

it("carries a custom field's stable refusal reason into the issue", () => {
  const registry = createCustomFields([postcodeRefusing("unknown_postcode")]);
  const result = validateAnswers(
    definition,
    { postcode: { type: "custom", value: "x" } },
    false,
    registry,
  );

  expect(issuesOf(result)).toEqual([
    { code: "invalid_custom_value", path: ["postcode"], reason: "unknown_postcode" },
  ]);
});

it("drops a custom refusal reason that is free text rather than a code", () => {
  const registry = createCustomFields([postcodeRefusing("Postcode 12345 is unknown")]);
  const result = validateAnswers(
    definition,
    { postcode: { type: "custom", value: "x" } },
    false,
    registry,
  );

  expect(issuesOf(result)).toEqual([{ code: "invalid_custom_value", path: ["postcode"] }]);
});

it("formats issues in English and lets callers override by code or reason", () => {
  const required: Issue = { code: "required", path: ["name"] };
  const unknown: Issue = { code: "invalid", path: ["x"], reason: "unknown_field_reference" };
  const custom: Issue = {
    code: "invalid_custom_value",
    path: ["postcode"],
    reason: "unknown_postcode",
  };

  expect(formatIssue(required)).toBe("This field is required.");
  expect(formatIssue(unknown)).toMatch(/refers to a field that does not exist/);
  expect(formatIssue(custom)).toBe("This value is not valid.");
  expect(
    formatIssue(custom, { "invalid_custom_value:unknown_postcode": "We do not deliver there." }),
  ).toBe("We do not deliver there.");
  expect(
    formatIssue(required, { required: (issue) => `${issue.path.join(".")} is required` }),
  ).toBe("name is required");
});
