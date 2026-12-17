import { isRecord } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import { requireId } from "./request.ts";
import { requireSubmissionPageSize, requireTimestamp } from "./review.ts";
import type { SubmissionSummary } from "./review.ts";
import type { WriteScope } from "./store.ts";
import type { DraftRef, Receipt } from "./types.ts";

export interface CollectorSubmissionSummary extends Omit<SubmissionSummary, "id"> {
  readonly ref: DraftRef;
  readonly lastSavedAt: string;
}

type CollectorPosition = {
  readonly id: string;
  readonly lastSavedAt: string;
};

export interface CollectorSubmissionCursor extends CollectorPosition {
  readonly signature: string;
}

export interface ListCollectorSubmissionsInput {
  readonly formId: string;
  readonly status?: Receipt["status"];
  readonly limit?: number;
  readonly cursor?: CollectorSubmissionCursor;
}

export interface CollectorSubmissionPage {
  readonly items: readonly CollectorSubmissionSummary[];
  readonly nextCursor: CollectorSubmissionCursor | null;
}

export interface CollectorSubmissionQuery {
  readonly formId: string;
  readonly status: Receipt["status"] | undefined;
  readonly after: CollectorPosition | null;
  readonly limit: number;
}

export function parseCollectorList(input: ListCollectorSubmissionsInput) {
  const allowed = ["formId", "status", "limit", "cursor"];
  if (!isRecord(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new FormsError("INVALID_REQUEST", "Unknown collector submission filter.");
  }
  const { status, cursor } = input;
  if (status !== undefined && status !== "draft" && status !== "finalized") {
    throw new FormsError("INVALID_REQUEST", "Invalid submission status.");
  }
  const formId = requireId(input.formId);
  const limit = requireSubmissionPageSize(input.limit);
  if (cursor === undefined) return { formId, limit, status, after: null };
  if (
    !isRecord(cursor) ||
    typeof cursor.signature !== "string" ||
    !/^[a-f0-9]{64}$/.test(cursor.signature) ||
    cursor.signature.length !== 64
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid collector submission cursor.");
  }

  return {
    formId,
    limit,
    status,
    after: { id: requireId(cursor.id), lastSavedAt: requireTimestamp(cursor.lastSavedAt) },
  };
}

export function collectorCursorParts(
  scope: WriteScope,
  formId: string,
  status: Receipt["status"] | undefined,
  position: CollectorPosition,
): readonly unknown[] {
  return [
    "forms-collector-cursor-v1",
    scope.tenantId,
    scope.collectorId,
    formId,
    status ?? null,
    position.id,
    position.lastSavedAt,
  ];
}

export function projectCollectorSummary(
  row: CollectorSubmissionSummary,
): CollectorSubmissionSummary {
  return {
    ref: { id: row.ref.id, version: row.ref.version },
    form: { id: row.form.id, revisionId: row.form.revisionId },
    status: row.status,
    createdAt: row.createdAt,
    lastSavedAt: row.lastSavedAt,
    ...(row.outcomeId !== undefined && { outcomeId: row.outcomeId }),
  };
}
