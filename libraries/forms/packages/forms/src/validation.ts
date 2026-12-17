import { validateContext, validateDefinition } from "@makerkit/forms-core";
import type { ContextValues, CustomFields, Definition } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import type { SubmissionRecord } from "./store.ts";
import type { Acceptance } from "./types.ts";

export function definitionOf(input: unknown, stored = false, customFields?: CustomFields) {
  const result = validateDefinition(input, customFields);
  if (!result.ok) {
    if (result.issues.some((issue) => issue.code === "extension_failed")) {
      throw new FormsError("EXTENSION_FAILED", "A custom field extension failed.", result.issues);
    }
    throw new FormsError(
      stored ? "UNSUPPORTED_DEFINITION" : "INVALID_DEFINITION",
      "Invalid form definition.",
      result.issues,
    );
  }
  return result.value;
}

export function notFound(): never {
  throw new FormsError("NOT_FOUND", "The requested form or submission was not found.");
}

/** Refuses an operation that needs an optional store method the configured store lacks. */
export function unsupportedStoreFeature(message: string): never {
  throw new FormsError("UNSUPPORTED_STORE_FEATURE", message);
}

export function requireOpen(acceptance: Acceptance, isNew: boolean): void {
  if (acceptance === "closed" || (acceptance === "closing" && isNew)) {
    throw new FormsError("COLLECTION_CLOSED", "This revision is not accepting this submission.");
  }
}

export function requireCurrentDraft(draft: SubmissionRecord, version: number): void {
  if (draft.superseded || draft.ref.version !== version) {
    throw new FormsError("STALE_REVISION", "The draft has changed.");
  }
  if (draft.status === "finalized") {
    throw new FormsError("SUBMISSION_FINALIZED", "The submission is finalized.");
  }
}

export function requireCollectionContext(
  definition: Definition,
  context?: ContextValues,
): ContextValues {
  const checked = validateContext(definition, context);
  if (!checked.ok) {
    throw new FormsError("INVALID_CONTEXT", "Check the submission context.", checked.issues);
  }
  return checked.value;
}
