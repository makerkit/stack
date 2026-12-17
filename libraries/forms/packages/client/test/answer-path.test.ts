import type { Answers } from "@makerkit/forms";
import { expect, it } from "vite-plus/test";
import { resolveFormAnswerPath, resolveFormFieldName } from "../src/index.ts";

const first = { id: "warehouse.az", values: { sites: [{ id: "office[7]", values: {} }] } };
const second = { id: "mailroom", values: {} };

it("round trips rows and missing leaf answers in either notation after reordering", () => {
  const before: Answers = { contacts: [first, second] };
  const after: Answers = { contacts: [second, first] };
  const path = ["contacts", first.id, "sites", "office[7]", "zip"];
  const row = path.slice(0, -1);

  expect(resolveFormFieldName(before, path, "dot")).toBe("contacts.0.values.sites.0.values.zip");
  expect(resolveFormFieldName(after, path, "dot")).toBe("contacts.1.values.sites.0.values.zip");
  expect(resolveFormFieldName(after, path, "bracket")).toBe(
    "contacts[1].values.sites[0].values.zip",
  );
  expect(resolveFormAnswerPath(after, "contacts.1.values.sites.0.values.zip", "dot")).toEqual(path);
  expect(resolveFormAnswerPath(after, "contacts[1].values.sites[0].values.zip", "bracket")).toEqual(
    path,
  );
  expect(resolveFormAnswerPath(after, "contacts[1].values.sites[0]", "bracket")).toEqual(row);
  expect(resolveFormFieldName(after, row, "bracket")).toBe("contacts[1].values.sites[0]");
  expect(resolveFormAnswerPath(after, "company", "dot")).toEqual(["company"]);
});

it("rejects unsafe names, removed rows, scalar arrays, and invalid indices", () => {
  const answers: Answers = { contacts: [second], topics: ["billing"] };

  expect(resolveFormFieldName(answers, ["contacts", first.id, "email"], "bracket")).toBeUndefined();
  expect(resolveFormFieldName(answers, ["constructor"], "dot")).toBeUndefined();
  expect(resolveFormAnswerPath(answers, "topics[0]", "bracket")).toBeUndefined();
  for (const name of [
    "contacts.0.values.email",
    "contacts[3]",
    "contacts[01]",
    "contacts[0].values",
    "contacts[0].email",
    "contacts[0].values.constructor",
  ]) {
    expect(resolveFormAnswerPath(answers, name, "bracket")).toBeUndefined();
  }
});
