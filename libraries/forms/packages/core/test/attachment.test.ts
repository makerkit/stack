import { expect, expectTypeOf, it } from "vite-plus/test";
import {
  defineForm,
  evaluateProgress,
  listAttachmentReferences,
  validateAnswers,
  validateDefinition,
  validateFinalAnswers,
} from "../src/index.ts";
import type { AnswersFor } from "../src/index.ts";

const upload = defineForm({
  formatVersion: 1,
  fields: [
    { id: "records", label: "Supporting records", type: "attachment", minFiles: 2, maxFiles: 3 },
  ],
});

it("checks opaque attachment IDs and counts without requiring all files in a draft", () => {
  expectTypeOf<AnswersFor<typeof upload>["records"]>().toEqualTypeOf<
    readonly `file_${string}`[] | undefined
  >();
  expect(validateAnswers(upload, { records: ["file_pending"] }, false).ok).toBe(true);
  expect(evaluateProgress(upload, {}).steps[0]?.requiredFieldIds).toEqual(["records"]);
  expect(validateFinalAnswers(upload, { records: ["file_pending"] })).toEqual({
    ok: false,
    issues: [{ code: "too_few_files", path: ["records"] }],
  });
  for (const records of [
    ["file_repeat", "file_repeat"],
    ["https://example.com/file"],
    ["../file"],
  ]) {
    expect(validateFinalAnswers(upload, { records })).toEqual({
      ok: false,
      issues: [{ code: "invalid_attachment", path: ["records"] }],
    });
  }
  expect(
    validateFinalAnswers(upload, { records: ["file_a", "file_b", "file_c", "file_d"] }),
  ).toEqual({
    ok: false,
    issues: [{ code: "too_many_files", path: ["records"] }],
  });
});

it("collects only active attachments using stable repeat item paths", () => {
  const form = defineForm({
    formatVersion: 2,
    steps: [
      {
        id: "intake",
        fields: [
          {
            type: "repeat",
            id: "guests",
            label: "Guests",
            maxItems: 4,
            fields: [
              { type: "boolean", id: "needs_docs", label: "Needs docs" },
              {
                type: "attachment",
                id: "document",
                label: "Document",
                maxFiles: 1,
                visibleWhen: { field: "needs_docs", equals: true },
              },
            ],
          },
        ],
      },
    ],
  });
  const checked = validateFinalAnswers(form, {
    guests: [
      { id: "alex", values: { needs_docs: true, document: ["file_pass"] } },
      { id: "sam", values: { needs_docs: false, document: ["file_hidden"] } },
    ],
  });
  if (!checked.ok) throw new Error("Expected active attachment snapshot.");

  expect(listAttachmentReferences(form, checked.value.answers)).toEqual([
    { path: ["guests", "alex", "document"], fileIds: ["file_pass"] },
  ]);
  expect(validateDefinition({ ...form, context: upload.fields }).ok).toBe(false);
});
