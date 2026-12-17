import { isFieldId, isRecord } from "@makerkit/forms-core";
import type { Answers } from "@makerkit/forms-core";
import type { ExportAnswerPath } from "./export-answers.ts";
import { parseAnswerSelection } from "./export-answers.ts";
import { FormsError } from "./errors.ts";
import type { SubmissionFilters, SubmissionSummary } from "./review.ts";
import { parseSubmissionFilters, requireSubmissionPageSize } from "./review.ts";
import { requireId, requireVersion } from "./request.ts";
import type { DraftRef } from "./types.ts";

export interface ReviewOrder {
  readonly direction: "asc" | "desc";
  readonly by:
    | "createdAt"
    | "finalizedAt"
    | {
        readonly fieldId: string;
        readonly customValue?: true;
        readonly valueType: "number" | "decimal" | "text" | "date" | "time";
      };
}
export interface ReviewCursor extends DraftRef {
  readonly signature: string;
}
export interface ReviewQuery extends SubmissionFilters {
  readonly answerPaths?: readonly ExportAnswerPath[];
  readonly order?: ReviewOrder;
  readonly limit?: number;
  readonly cursor?: ReviewCursor;
}
export interface ReviewRow extends SubmissionSummary {
  readonly answers: Answers;
  readonly version: number;
  readonly finalizedAt: string | null;
}
export interface ReviewPage {
  readonly items: readonly ReviewRow[];
  readonly nextCursor: ReviewCursor | null;
}
export interface ReviewStoreQuery {
  readonly filters: SubmissionFilters;
  readonly order: ReviewOrder;
  readonly after: DraftRef | null;
  readonly limit: number;
  readonly answerRootFields: readonly string[];
}

export interface ReviewMeasure {
  readonly fieldId: string;
  readonly customValue?: true;
  readonly valueType: "decimal" | "number";
}
export interface ReviewAggregateInput extends SubmissionFilters {
  readonly measure?: ReviewMeasure;
}
export interface ReviewAggregate {
  readonly total: number;
  readonly finalized: number;
  readonly timed: number;
  readonly averageCompletionMs: number | null;
  readonly values?: {
    readonly count: number;
    readonly sum: string | null;
    readonly min: string | null;
    readonly max: string | null;
    readonly average: string | null;
  };
}

function parseOrder(order: ReviewOrder | undefined): ReviewOrder {
  if (order === undefined) return { direction: "desc", by: "createdAt" };
  if (!isRecord(order) || (order.direction !== "asc" && order.direction !== "desc")) {
    throw new FormsError("INVALID_REQUEST", "Invalid sort direction.");
  }
  const { direction, by } = order;
  if (by === "createdAt" || by === "finalizedAt") return { direction, by };
  if (
    !isRecord(by) ||
    (by.customValue !== undefined && by.customValue !== true) ||
    !isFieldId(by.fieldId) ||
    !["text", "number", "decimal", "time", "date"].includes(by.valueType)
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid review sort field.");
  }
  return {
    direction,
    by: {
      fieldId: by.fieldId,
      valueType: by.valueType,
      ...(by.customValue && { customValue: by.customValue }),
    },
  };
}

export function parseReviewQuery(input: ReviewQuery) {
  const filters = parseSubmissionFilters(input);
  const order = parseOrder(input.order);
  const limit = requireSubmissionPageSize(input.limit);
  const paths = input.answerPaths === undefined ? [] : input.answerPaths;
  const selection = parseAnswerSelection(paths);
  if (!selection || paths.length > 25)
    throw new FormsError("INVALID_REQUEST", "Select up to 25 review columns.");
  let after: DraftRef | null = null;
  if (input.cursor !== undefined) {
    if (!isRecord(input.cursor)) throw new FormsError("INVALID_REQUEST", "Invalid review cursor.");
    after = { id: requireId(input.cursor.id), version: requireVersion(input.cursor.version) };
  }
  return { filters, order, limit, paths, selection, after };
}

export function parseReviewAggregate(input: ReviewAggregateInput) {
  const filters = parseSubmissionFilters(input);
  const { measure } = input;
  if (measure === undefined) return { filters };
  if (
    !isRecord(measure) ||
    (measure.customValue !== undefined && measure.customValue !== true) ||
    !isFieldId(measure.fieldId) ||
    (measure.valueType !== "decimal" && measure.valueType !== "number")
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid numeric measure.");
  }
  return {
    filters,
    measure: {
      fieldId: measure.fieldId,
      valueType: measure.valueType,
      ...(measure.customValue && { customValue: measure.customValue }),
    },
  };
}
