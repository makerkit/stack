import type { Answers, Issue } from "@makerkit/forms";
import { expect, it } from "vite-plus/test";
import { mapFormIssues } from "../src/index.ts";

const answers: Answers = {
  contacts: [
    { id: "second", values: {} },
    { id: "first", values: { locations: [{ id: "office", values: {} }] } },
  ],
};

it("resolves stable nested row IDs to each library's current array indexes", () => {
  const missingEmail: Issue = { code: "required", path: ["contacts", "first", "email"] };
  const invalidZip: Issue = {
    code: "invalid_format",
    path: ["contacts", "first", "locations", "office", "zip"],
  };
  expect(
    mapFormIssues(answers, [missingEmail, invalidZip], {
      arrayNotation: "dot",
      isField: () => true,
    }).fields,
  ).toEqual({
    "contacts.1.values.email": [missingEmail],
    "contacts.1.values.locations.0.values.zip": [invalidZip],
  });
  expect(
    mapFormIssues(answers, [invalidZip], { arrayNotation: "bracket", isField: () => true }).fields,
  ).toEqual({
    "contacts[1].values.locations[0].values.zip": [invalidZip],
  });
});

it("preserves issues for removed rows and errors without a registered control", () => {
  const removed: Issue = { code: "invalid_lookup", path: ["contacts", "removed", "vendor"] };
  const step: Issue = { code: "check_failed", path: ["registration"], checkId: "all_contacts" };
  const field: Issue = { code: "required", path: ["company"] };
  const root: Issue = { code: "invalid", path: [] };
  expect(
    mapFormIssues(answers, [removed, step, field, root], {
      arrayNotation: "dot",
      isField: (name) => name === "company",
    }),
  ).toEqual({ fields: { company: [field] }, form: [removed, step, root] });
});
