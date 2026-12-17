import { isRecord } from "@makerkit/forms-core";
import type { Definition } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import { requireId, requireToken } from "./request.ts";
import type { Acceptance, EditableRef, PolicyRef, PublishedRef } from "./types.ts";

export interface FormSummary {
  readonly ref: EditableRef;
  readonly key: string;
  readonly archivedAt?: string;
  readonly purging?: true;
  readonly publishedRef: PublishedRef | null;
}

export interface EditableForm extends FormSummary {
  readonly definition: Definition;
  readonly policy: PolicyRef | null;
}

export interface CatalogFilter {
  readonly state?: "active" | "archived";
  readonly search?: string;
}
export interface CollectionWindow {
  readonly opensAt?: string;
  readonly closesAt?: string;
}

function windowBound(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  if (
    typeof input !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input) ||
    input.startsWith("0000") ||
    !Number.isFinite(Date.parse(input)) ||
    new Date(input).toISOString() !== input
  ) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Use a UTC timestamp with milliseconds for collection windows.",
    );
  }
  return input;
}

export function parseWindow(input: CollectionWindow): CollectionWindow {
  const opensAt = windowBound(input.opensAt);
  const closesAt = windowBound(input.closesAt);
  if (opensAt && closesAt && opensAt >= closesAt)
    throw new FormsError("INVALID_REQUEST", "Collection must open before it closes.");
  return { ...(opensAt && { opensAt }), ...(closesAt && { closesAt }) };
}

export interface ListFormsInput extends CatalogFilter {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface FormPage {
  readonly items: readonly FormSummary[];
  readonly nextCursor: string | null;
}

export function parseListForms(input: ListFormsInput) {
  if (!isRecord(input)) throw new FormsError("INVALID_REQUEST", "Expected a form list request.");

  const limit = input.limit === undefined ? 25 : input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new FormsError("INVALID_REQUEST", "Form page size must be between 1 and 100.");
  }

  const after = input.cursor === undefined ? null : requireToken(input.cursor, "form cursor");
  const { state } = input;
  if (state !== undefined && state !== "active" && state !== "archived")
    throw new FormsError("INVALID_REQUEST", "Invalid form status.");
  const search = input.search === undefined ? undefined : requireToken(input.search, "form search");
  const filter: CatalogFilter = { ...(state && { state }), ...(search && { search }) };
  return { after, limit, filter };
}

export interface RevisionSummary extends CollectionWindow {
  readonly ref: PublishedRef;
  readonly editableVersion: number | null;
  readonly publishedAt: string | null;
  readonly acceptance: Acceptance;
}

export interface RevisionCursor {
  readonly ref: PublishedRef;
  readonly editableVersion: number | null;
}

export interface ListRevisionsInput {
  readonly formId: string;
  readonly limit?: number;
  readonly cursor?: RevisionCursor;
}

export interface RevisionPage {
  readonly items: readonly RevisionSummary[];
  readonly nextCursor: RevisionCursor | null;
}

export function parseListRevisions(input: ListRevisionsInput) {
  if (!isRecord(input))
    throw new FormsError("INVALID_REQUEST", "Expected a revision list request.");

  const formId = requireId(input.formId);
  const limit = input.limit === undefined ? 25 : input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new FormsError("INVALID_REQUEST", "Revision page size must be between 1 and 100.");
  }
  if (input.cursor === undefined) return { formId, limit, after: null };

  const { cursor } = input;
  if (!isRecord(cursor) || !isRecord(cursor.ref) || requireId(cursor.ref.id) !== formId) {
    throw new FormsError("INVALID_REQUEST", "The cursor does not match the form.");
  }
  const version = cursor.editableVersion;
  if (version !== null && (!Number.isInteger(version) || version < 1 || version > 2_147_483_647)) {
    throw new FormsError("INVALID_REQUEST", "Invalid revision cursor version.");
  }

  return {
    formId,
    limit,
    after: {
      ref: { id: formId, revisionId: requireId(cursor.ref.revisionId) },
      editableVersion: version,
    },
  };
}
