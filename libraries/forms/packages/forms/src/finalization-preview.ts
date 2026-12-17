import { isRecord } from "@makerkit/forms-core";
import type { Answers } from "@makerkit/forms-core";
import type { WriteScope } from "./store.ts";
import type { DraftRef, PublishedRef } from "./types.ts";

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!isRecord(value)) return value;

  const entries = Object.keys(value)
    .sort()
    .map((key) => [key, canonicalValue(value[key])]);
  return Object.fromEntries(entries);
}

export function finalizationPreviewPayload(
  scope: WriteScope,
  form: PublishedRef,
  draft: DraftRef,
  answers: Answers,
): readonly unknown[] {
  return [
    "forms:finalization-preview:v1",
    scope.tenantId,
    scope.collectorId,
    form.id,
    form.revisionId,
    draft.id,
    draft.version,
    canonicalValue(answers),
  ];
}
