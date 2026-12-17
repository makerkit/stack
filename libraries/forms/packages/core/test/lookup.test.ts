import { expect, expectTypeOf, it } from "vite-plus/test";
import {
  defineForm,
  renameDefinitionId,
  listLookupReferences,
  validateAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { AnswersFor } from "../src/index.ts";

const supplier = {
  id: "supplier",
  type: "lookup",
  label: "Supplier",
  source: { id: "supplierCatalog", version: 3 },
} as const;

const products = {
  id: "products",
  type: "multi_lookup",
  label: "Products",
  source: { id: "productCatalog", version: 1 },
  minSelections: 2,
  maxSelections: 3,
} as const;

it("validates multi-lookup limits and canonicalizes selections", () => {
  const definition = defineForm({ formatVersion: 1, fields: [products] });
  expectTypeOf<AnswersFor<typeof definition>["products"]>().toEqualTypeOf<
    readonly string[] | undefined
  >();
  expect(validateAnswers(definition, { products: ["42"] }, false).ok).toBe(true);
  expect(validateFinalAnswers(definition, { products: ["42"] })).toMatchObject({
    ok: false,
    issues: [{ code: "too_few_selections", path: ["products"] }],
  });
  expect(validateFinalAnswers(definition, { products: [] })).toMatchObject({
    ok: false,
    issues: [{ code: "required", path: ["products"] }],
  });
  expect(validateAnswers(definition, { products: ["42", "42"] }, false)).toMatchObject({
    ok: false,
    issues: [{ code: "invalid_lookup", path: ["products"] }],
  });
  expect(validateAnswers(definition, { products: ["A", "B", "C", "D"] }, false)).toMatchObject({
    ok: false,
    issues: [{ code: "too_many_selections", path: ["products"] }],
  });
  expect(validateFinalAnswers(definition, { products: ["SKU:upgrade", "42"] })).toMatchObject({
    ok: true,
    value: { answers: { products: ["42", "SKU:upgrade"] } },
  });
});

it("resolves includes rules and verifies each active selection at the stable repeat path", () => {
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "quote",
        fields: [
          {
            id: "lines",
            type: "repeat",
            label: "Quote lines",
            maxItems: 2,
            fields: [
              { id: "active", type: "boolean", label: "Include this line" },
              { ...products, visibleWhen: { field: "active", equals: true } },
              {
                id: "notes",
                type: "text",
                label: "Upgrade notes",
                visibleWhen: { op: "includes", field: "products", value: "SKU:upgrade" },
              },
            ],
          },
        ],
      },
    ],
  });
  const result = validateFinalAnswers(definition, {
    lines: [
      { id: "line1", values: { active: true, products: ["SKU:upgrade", "42"], notes: "Included" } },
      { id: "line2", values: { active: false, products: ["obsolete"], notes: "Excluded" } },
    ],
  });
  if (!result.ok) throw new Error("Expected a valid quote.");
  expect(result.value.answers.lines).toEqual([
    { id: "line1", values: { active: true, products: ["42", "SKU:upgrade"], notes: "Included" } },
    { id: "line2", values: { active: false } },
  ]);
  expect(listLookupReferences(definition, result.value.answers)).toEqual(
    ["42", "SKU:upgrade"].map((selectedId) => ({
      path: ["lines", "line1", "products"],
      source: products.source,
      selectedId,
    })),
  );
});

it("accepts a stable record ID and validates the versioned source", () => {
  const definition = defineForm({ formatVersion: 1, fields: [supplier] });
  expectTypeOf<AnswersFor<typeof definition>["supplier"]>().toEqualTypeOf<string | undefined>();
  expect(validateAnswers(definition, { supplier: "vendor:SKU-14" }, false)).toEqual({
    ok: true,
    value: { supplier: "vendor:SKU-14" },
  });
  for (const value of ["", " padded ", "x".repeat(129), ["SKU-14"]]) {
    expect(validateAnswers(definition, { supplier: value }, false)).toEqual({
      ok: false,
      issues: [{ code: "invalid_lookup", path: ["supplier"] }],
    });
  }
  expect(
    validateDefinition({
      ...definition,
      fields: [{ ...supplier, source: { ...supplier.source, version: 0 } }],
    }).ok,
  ).toBe(false);
  expect(
    validateDefinition({
      formatVersion: 2,
      context: [supplier],
      steps: [{ id: "pick", fields: [supplier] }],
    }).ok,
  ).toBe(false);
});

it("supports scoped rules and extracts only active selections", () => {
  const definition = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "pick",
        fields: [
          {
            type: "repeat",
            id: "items",
            label: "Items",
            maxItems: 3,
            fields: [
              { id: "active", type: "boolean", label: "Active" },
              { ...supplier, visibleWhen: { field: "active", equals: true } },
              {
                id: "note",
                type: "text",
                label: "Note",
                visibleWhen: { field: "supplier", equals: "priority-1" },
              },
            ],
          },
        ],
      },
    ],
  });
  const checked = validateFinalAnswers(definition, {
    items: [
      { id: "one", values: { active: true, supplier: "priority-1", note: "Keep" } },
      { id: "two", values: { active: false, supplier: "excluded", note: "Omit" } },
    ],
  });
  if (!checked.ok) throw new Error("Expected an active answer snapshot.");

  expect(checked.value.answers.items).toEqual([
    { id: "one", values: { active: true, supplier: "priority-1", note: "Keep" } },
    { id: "two", values: { active: false } },
  ]);
  expect(listLookupReferences(definition, checked.value.answers)).toEqual([
    { path: ["items", "one", "supplier"], source: supplier.source, selectedId: "priority-1" },
  ]);
});

it("binds only earlier single selections and omits inactive cascading answers", () => {
  const items = { ...products, bindings: [{ parameter: "owner", field: "supplier" }] } as const;
  const form = defineForm({
    formatVersion: 2,
    steps: [{ id: "order", fields: [supplier, items] }],
  });
  const answers = { supplier: "a", products: ["p1", "p2"] };
  expect(listLookupReferences(form, answers).at(-1)).toMatchObject({ parameters: { owner: "a" } });
  expect(validateFinalAnswers(form, { products: ["p1", "p2"] })).toMatchObject({
    ok: true,
    value: { answers: {} },
  });
  expect(
    validateDefinition({ formatVersion: 2, steps: [{ id: "order", fields: [items, supplier] }] })
      .ok,
  ).toBe(false);
  expect(validateDefinition({ formatVersion: 1, fields: [supplier, items] }).ok).toBe(false);
  const renamed = renameDefinitionId(form, ["steps", "0", "fields", "0"], "vendor");
  expect(renamed).toMatchObject({
    ok: true,
    value: {
      definition: {
        steps: [
          { fields: [{ id: "vendor" }, { bindings: [{ parameter: "owner", field: "vendor" }] }] },
        ],
      },
    },
  });
});

it("resolves a dependent lookup independently for each repeat row", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "order",
        fields: [
          {
            id: "lines",
            type: "repeat",
            label: "Lines",
            maxItems: 3,
            fields: [
              supplier,
              { ...products, bindings: [{ parameter: "owner", field: "supplier" }] },
            ],
          },
        ],
      },
    ],
  });
  const result = validateFinalAnswers(form, {
    lines: [
      { id: "r1", values: { supplier: "a", products: ["p1", "p2"] } },
      { id: "r2", values: { products: ["old", "stale"] } },
    ],
  });
  if (!result.ok) throw new Error("Expected valid answers");
  expect(listLookupReferences(form, result.value.answers)).toHaveLength(3);
  expect(listLookupReferences(form, result.value.answers).at(-1)).toMatchObject({
    parameters: { owner: "a" },
    path: ["lines", "r1", "products"],
  });
});

it("counts only active bound lookup values across repeat rows", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "order",
        fields: [
          {
            type: "repeat",
            id: "rows",
            label: "Rows",
            maxItems: 2,
            fields: [
              {
                type: "choice",
                id: "country",
                label: "Country",
                options: [
                  { id: "fr", label: "France" },
                  { id: "jp", label: "Japan" },
                ],
              },
              { ...supplier, bindings: [{ field: "country", parameter: "region" }] },
            ],
          },
          {
            type: "calculated",
            id: "total",
            label: "Distinct suppliers",
            formula: { op: "distinct_count", group: "rows", field: "supplier" },
          },
        ],
      },
    ],
  });
  const first = { id: "a", values: { country: "fr", supplier: "paris" } };
  const second = { id: "b", values: { supplier: "hidden" } };
  expect(validateFinalAnswers(form, { rows: [first, second] })).toMatchObject({
    ok: true,
    value: { answers: { total: 1 } },
  });
  expect(
    validateFinalAnswers(form, { rows: [first, { id: "b", values: { country: "jp" } }] }),
  ).toMatchObject({ ok: false, issues: [{ code: "calculation_incomplete" }] });
});
