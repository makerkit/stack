import type { FlowDefinition, MultiLookupField, SubmitRequest } from "@makerkit/forms";
import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type { SubmitResult } from "../src/index.ts";

const form = { id: "form", revisionId: "revision" };
const draftRef = { id: "draft", version: 1 };
const products = {
  type: "multi_lookup",
  id: "products",
  label: "Products",
  source: { id: "catalog", version: 1 },
} as const satisfies MultiLookupField;
const publication = { ref: form, definition: { formatVersion: 1, fields: [products] } } as const;

it("preserves independent catalog additions and removals when rebasing a pinned draft", async () => {
  const original = {
    form,
    ref: draftRef,
    status: "draft",
    answers: { products: ["retired", "standard"] },
  } as const;
  const latest = {
    ...original,
    ref: { ...draftRef, version: 2 },
    answers: { products: ["42", "retired"] },
  };
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>().mockResolvedValue({
    kind: "committed",
    receipt: { submission: { ...draftRef, version: 3 }, status: "draft", replayed: false },
  });
  const session = createFormSession({
    initial: { submission: original },
    publication,
    transport: { submit },
  });

  session.setAnswer("products", ["standard", "SKU:upgrade"]);
  expect(session.rebase(latest)).toEqual({ kind: "rebased" });
  expect(session.getSnapshot().answers.products).toEqual(["42", "SKU:upgrade"]);
  await expect(session.save()).resolves.toMatchObject({ kind: "committed" });
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      submission: latest.ref,
      changes: { set: { products: ["42", "SKU:upgrade"] }, clear: [] },
    }),
  );
});

it("reports a scoped selection limit and preserves other row edits when it is resolved", () => {
  const definition = {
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
              { ...products, maxSelections: 2 },
              { type: "text", id: "note", label: "Note" },
            ],
          },
        ],
      },
    ],
  } as const satisfies FlowDefinition;
  const original = {
    form,
    ref: draftRef,
    status: "draft",
    answers: { lines: [{ id: "line-1", values: { products: ["base"], note: "Before" } }] },
  } as const;
  const latest = {
    ...original,
    ref: { ...draftRef, version: 2 },
    answers: {
      lines: [{ id: "line-1", values: { products: ["base", "server"], note: "Before" } }],
    },
  };
  const session = createFormSession({
    publication: { ref: form, definition },
    initial: { submission: original },
    transport: { submit: vi.fn() },
  });
  session.editRepeat(["lines"], {
    op: "update",
    itemId: "line-1",
    set: { products: ["base", "local"], note: "My note" },
  });

  const path = ["lines", "line-1", "products"];
  expect(session.rebase(latest)).toMatchObject({
    kind: "conflict",
    conflicts: [
      {
        kind: "selection_limit",
        path,
        base: ["base"],
        local: ["base", "local"],
        server: ["base", "server"],
      },
    ],
  });
  expect(
    session.rebase(latest, [{ kind: "selection_limit", path, choice: "take-server" }]),
  ).toEqual({
    kind: "rebased",
  });
  expect(session.getSnapshot().answers.lines).toEqual([
    { id: "line-1", values: { products: ["base", "server"], note: "My note" } },
  ]);
});

it("keeps a whole-answer clear as a conflict and rejects a mismatched publication", () => {
  const original = {
    form,
    ref: draftRef,
    status: "draft",
    answers: { products: ["base"] },
  } as const;
  const session = createFormSession({
    publication,
    initial: { submission: original },
    transport: { submit: vi.fn() },
  });
  session.clearAnswer("products");
  expect(
    session.rebase({
      ...original,
      ref: { ...draftRef, version: 2 },
      answers: { products: ["base", "server"] },
    }),
  ).toMatchObject({
    kind: "conflict",
    conflicts: [{ kind: "answer", path: ["products"], local: undefined }],
  });
  expect(() =>
    createFormSession({
      publication: { ...publication, ref: { ...form, revisionId: "other" } },
      initial: { submission: original },
      transport: { submit: vi.fn() },
    }),
  ).toThrow(TypeError);
});
