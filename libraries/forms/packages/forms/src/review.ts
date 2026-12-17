import {
  isFieldId,
  isLookupId,
  isFormattedValue,
  normalizeDecimal,
  isRecord,
  isRepeatItemId,
  isScalarAnswer,
  isWellFormedText,
  MAX_REPEAT_DEPTH,
} from "@makerkit/forms-core";
import type { ScalarAnswer } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import { requireId, requireToken } from "./request.ts";
import type { PublishedRef, Receipt } from "./types.ts";

export interface SubmissionSummary {
  readonly id: string;
  readonly form: PublishedRef;
  readonly status: Receipt["status"];
  readonly createdAt: string;
  readonly outcomeId?: string;
}

export interface SubmissionCursor {
  readonly id: string;
  readonly createdAt: string;
  readonly formId: string;
  readonly status?: Receipt["status"];
  readonly filterKey?: string;
}

export type AnswerRangeOperator = "lt" | "lte" | "gt" | "gte";

export type AnswerRangeFilter = {
  readonly customValue?: true;
  readonly fieldId: string;
  readonly op: AnswerRangeOperator;
} & (
  | { readonly valueType: "number"; readonly value: number }
  | { readonly valueType: "decimal" | "date" | "time"; readonly value: string }
);

export type AnswerFilter = { readonly customValue?: true } & (
  | { readonly fieldId: string; readonly op: "equals"; readonly value: ScalarAnswer }
  | { readonly fieldId: string; readonly op: "contains" | "includes"; readonly value: string }
  | AnswerRangeFilter
);

export interface RepeatAnswerFilter {
  readonly path: readonly { readonly groupId: string; readonly itemId?: string }[];
  readonly answers: readonly AnswerFilter[];
}

export interface SubmissionFilters {
  readonly finalizedFrom?: string;
  readonly finalizedBefore?: string;
  readonly formId: string;
  readonly status?: Receipt["status"];
  readonly revisionId?: string;
  readonly createdFrom?: string;
  readonly createdBefore?: string;
  readonly outcomeId?: string;
  readonly checkpointStepId?: string;
  readonly answers?: readonly AnswerFilter[];
  readonly anyAnswers?: readonly AnswerFilter[];
  readonly repeatAnswers?: readonly RepeatAnswerFilter[];
}

interface SubmissionWindow {
  readonly createdFrom?: string;
  readonly createdBefore?: string;
}

export interface SubmissionFunnelInput extends SubmissionWindow {
  readonly form: PublishedRef;
}

export interface SubmissionFunnel {
  readonly form: PublishedRef;
  readonly started: number;
  readonly drafts: number;
  readonly finalized: number;
  readonly checkpoints: readonly {
    readonly stepId: string;
    readonly captured: number;
    readonly finalized: number;
  }[];
  readonly outcomes: readonly {
    readonly outcomeId: string | null;
    readonly finalized: number;
  }[];
}

export interface SubmissionQuery {
  readonly filters: SubmissionFilters;
  readonly after: Pick<SubmissionCursor, "id" | "createdAt"> | null;
  readonly limit: number;
}

export interface ListSubmissionsInput extends SubmissionFilters {
  readonly limit?: number;
  readonly cursor?: SubmissionCursor;
}

export interface SubmissionPage {
  readonly items: readonly SubmissionSummary[];
  readonly nextCursor: SubmissionCursor | null;
}

export function requireTimestamp(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    throw new FormsError("INVALID_REQUEST", "Expected a valid UTC timestamp with milliseconds.");
  }

  const milliseconds = Date.parse(value);
  if (
    !Number.isFinite(milliseconds) ||
    new Date(milliseconds).toISOString() !== value ||
    value.startsWith("0000")
  ) {
    throw new FormsError("INVALID_REQUEST", "Expected a valid UTC timestamp with milliseconds.");
  }
  return value;
}

function isRangeOperator(value: unknown): value is AnswerRangeOperator {
  return value === "lt" || value === "lte" || value === "gt" || value === "gte";
}

function parseRangeFilter(
  fieldId: string,
  op: AnswerRangeOperator,
  raw: Record<string, unknown>,
): AnswerRangeFilter {
  const { valueType, value } = raw;
  if (valueType === "number" && typeof value === "number" && Number.isFinite(value)) {
    return { fieldId, op, valueType, value };
  }
  if (
    (valueType === "date" || valueType === "time") &&
    typeof value === "string" &&
    value.length === (valueType === "date" ? 10 : 5) &&
    isFormattedValue(valueType, value)
  ) {
    return { fieldId, op, valueType, value };
  }
  if (valueType === "decimal" && typeof value === "string" && value.length <= 41) {
    const point = value.indexOf(".");
    const scale = point === -1 ? 0 : value.length - point - 1;
    const decimal = normalizeDecimal(value, { precision: 38, scale });
    if (decimal !== null) {
      const canonical = scale === 0 ? decimal : decimal.replace(/0+$/, "").replace(/[.]$/, "");
      return { fieldId, op, valueType, value: canonical };
    }
  }
  throw new FormsError("INVALID_REQUEST", "Invalid answer range type or value.");
}

function parseAnswerFilter(raw: unknown): AnswerFilter {
  if (isRecord(raw) && Object.hasOwn(raw, "customValue")) {
    const { customValue, ...filter } = raw;
    if (customValue !== true || filter.op === "includes")
      throw new FormsError("INVALID_REQUEST", "Expected a scalar custom value filter.");
    return { ...parseScalarFilter(filter), customValue: true };
  }
  return parseScalarFilter(raw);
}

function parseScalarFilter(raw: unknown): AnswerFilter {
  if (
    !isRecord(raw) ||
    !isFieldId(raw.fieldId) ||
    Object.keys(raw).some(
      (key) => key !== "fieldId" && key !== "op" && key !== "value" && key !== "valueType",
    )
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid answer filter.");
  }

  const { fieldId, op, value } = raw;
  if (isRangeOperator(op)) return parseRangeFilter(fieldId, op, raw);
  if (Object.hasOwn(raw, "valueType")) {
    throw new FormsError("INVALID_REQUEST", "Only range filters take a value type.");
  }

  if (op === "equals" && isScalarAnswer(value)) return { fieldId, op, value };
  if (op === "includes" && isLookupId(value)) return { fieldId, op, value };
  if (
    op === "contains" &&
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 200 &&
    isWellFormedText(value)
  ) {
    return { fieldId, op, value };
  }
  throw new FormsError("INVALID_REQUEST", "Invalid answer filter operation or value.");
}

const MAX_ANSWER_FILTERS = 5;

function canonicalFilters<Filter>(filters: readonly Filter[]): Filter[] {
  const unique = new Map(filters.map((filter) => [JSON.stringify(filter), filter]));
  return [...unique.entries()]
    .sort(([left], [right]) => {
      if (left < right) return -1;
      if (left > right) return 1;
      return 0;
    })
    .map(([, filter]) => filter);
}

function parseRepeatAnswerFilter(raw: unknown): RepeatAnswerFilter {
  if (
    !isRecord(raw) ||
    Object.keys(raw).some((key) => key !== "path" && key !== "answers") ||
    !Array.isArray(raw.path) ||
    raw.path.length === 0 ||
    raw.path.length > MAX_REPEAT_DEPTH ||
    !Array.isArray(raw.answers) ||
    raw.answers.length === 0 ||
    raw.answers.length > MAX_ANSWER_FILTERS
  ) {
    throw new FormsError("INVALID_REQUEST", "Expected a bounded repeat path and answer filters.");
  }

  const path = Array.from(raw.path as unknown[], (segment) => {
    if (
      !isRecord(segment) ||
      Object.keys(segment).some((key) => key !== "groupId" && key !== "itemId") ||
      !isFieldId(segment.groupId) ||
      (segment.itemId !== undefined && !isRepeatItemId(segment.itemId))
    ) {
      throw new FormsError("INVALID_REQUEST", "Invalid repeat path segment.");
    }

    const { groupId, itemId } = segment;
    return { groupId, ...(itemId !== undefined && { itemId }) };
  });

  return { path, answers: Array.from(raw.answers, parseAnswerFilter) };
}

function parseSubmissionWindow(input: SubmissionWindow): SubmissionWindow {
  const createdFrom =
    input.createdFrom === undefined ? undefined : requireTimestamp(input.createdFrom);
  const createdBefore =
    input.createdBefore === undefined ? undefined : requireTimestamp(input.createdBefore);
  if (createdFrom !== undefined && createdBefore !== undefined && createdFrom >= createdBefore) {
    throw new FormsError("INVALID_REQUEST", "The submission date range must advance forward.");
  }

  return {
    ...(createdFrom !== undefined && { createdFrom }),
    ...(createdBefore !== undefined && { createdBefore }),
  };
}

export function parseSubmissionFunnel(input: SubmissionFunnelInput): SubmissionFunnelInput {
  if (
    !isRecord(input) ||
    !isRecord(input.form) ||
    Object.keys(input).some(
      (key) => key !== "form" && key !== "createdFrom" && key !== "createdBefore",
    ) ||
    Object.keys(input.form).some((key) => key !== "id" && key !== "revisionId")
  ) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Expected a published form and optional creation window.",
    );
  }

  return {
    form: { id: requireId(input.form.id), revisionId: requireId(input.form.revisionId) },
    ...parseSubmissionWindow(input),
  };
}

export function parseSubmissionFilters(input: SubmissionFilters): SubmissionFilters {
  if (!isRecord(input)) {
    throw new FormsError("INVALID_REQUEST", "Expected submission filters.");
  }

  const formId = requireId(input.formId);
  const { status, outcomeId, checkpointStepId } = input;
  if (status !== undefined && status !== "draft" && status !== "finalized") {
    throw new FormsError("INVALID_REQUEST", "Invalid submission status.");
  }
  if (outcomeId !== undefined && !isFieldId(outcomeId)) {
    throw new FormsError("INVALID_REQUEST", "Invalid outcome ID.");
  }

  if (checkpointStepId !== undefined && !isFieldId(checkpointStepId)) {
    throw new FormsError("INVALID_REQUEST", "Invalid checkpoint step ID.");
  }

  const revisionId = input.revisionId === undefined ? undefined : requireId(input.revisionId);
  const window = parseSubmissionWindow(input);
  const finalizedFrom =
    input.finalizedFrom === undefined ? undefined : requireTimestamp(input.finalizedFrom);
  const finalizedBefore =
    input.finalizedBefore === undefined ? undefined : requireTimestamp(input.finalizedBefore);
  if (finalizedFrom && finalizedBefore && finalizedFrom >= finalizedBefore)
    throw new FormsError("INVALID_REQUEST", "The completion range must advance forward.");

  const rawAnswers = input.answers === undefined ? [] : input.answers;
  const any = input.anyAnswers === undefined ? [] : input.anyAnswers;
  const rawRepeats = input.repeatAnswers === undefined ? [] : input.repeatAnswers;
  if (
    !Array.isArray(any) ||
    any.length > MAX_ANSWER_FILTERS ||
    !Array.isArray(rawAnswers) ||
    rawAnswers.length > MAX_ANSWER_FILTERS ||
    !Array.isArray(rawRepeats) ||
    rawRepeats.length > MAX_ANSWER_FILTERS
  ) {
    throw new FormsError("INVALID_REQUEST", "Provide up to 5 answer filters.");
  }

  const repeats = Array.from(rawRepeats, parseRepeatAnswerFilter);
  const answerFilterCount =
    any.length +
    rawAnswers.length +
    repeats.reduce((count, repeat) => count + repeat.answers.length, 0);
  if (answerFilterCount > MAX_ANSWER_FILTERS) {
    throw new FormsError("INVALID_REQUEST", "Provide up to 5 answer filters.");
  }

  const answers = canonicalFilters(Array.from(rawAnswers, parseAnswerFilter));
  const repeatAnswers = canonicalFilters(
    repeats.map((filter) => ({
      path: filter.path,
      answers: canonicalFilters(filter.answers),
    })),
  );

  return {
    formId,
    ...(status !== undefined && { status }),
    ...(revisionId !== undefined && { revisionId }),
    ...window,
    ...(finalizedFrom && { finalizedFrom }),
    ...(finalizedBefore && { finalizedBefore }),
    ...(outcomeId !== undefined && { outcomeId }),
    ...(checkpointStepId !== undefined && { checkpointStepId }),
    ...(answers.length > 0 && { answers }),
    ...(repeatAnswers.length > 0 && { repeatAnswers }),
    ...(any.length && { anyAnswers: canonicalFilters(Array.from(any, parseAnswerFilter)) }),
  };
}

export function requireSubmissionPageSize(raw: unknown): number {
  const limit = raw === undefined ? 25 : raw;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new FormsError("INVALID_REQUEST", "Submission page size must be between 1 and 100.");
  }
  return limit;
}

export function parseListSubmissions(input: ListSubmissionsInput) {
  const filters = parseSubmissionFilters(input);
  const limit = requireSubmissionPageSize(input.limit);

  let after: SubmissionQuery["after"] = null;
  if (input.cursor !== undefined) {
    const cursor = input.cursor;
    if (
      !isRecord(cursor) ||
      requireId(cursor.formId) !== filters.formId ||
      cursor.status !== filters.status
    ) {
      throw new FormsError("INVALID_REQUEST", "The cursor does not match the submission filters.");
    }

    after = { id: requireId(cursor.id), createdAt: requireTimestamp(cursor.createdAt) };
  }

  return { filters, limit, after };
}

export type EraseSubmissionBatchInput = { readonly limit?: number } & (
  | { readonly formId: string; readonly createdBefore?: string; readonly all?: never }
  | { readonly createdBefore: string; readonly formId?: string; readonly all?: never }
  | { readonly all: true; readonly formId?: never; readonly createdBefore?: never }
);

export interface EraseCollectorSubmissionsInput {
  readonly collectorId: string;
  readonly formId?: string;
  readonly limit?: number;
}

export interface EraseSubmissionBatchResult {
  readonly erased: number;
  readonly hasMore: boolean;
}

export type EraseCollectorSubmissionsResult = EraseSubmissionBatchResult;

export interface EraseAbandonedDraftsInput {
  readonly lastSavedBefore: string;
  readonly formId?: string;
  readonly limit?: number;
}

function erasureLimit(input: unknown): number {
  const limit = input === undefined ? 25 : input;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new FormsError("INVALID_REQUEST", "Erasure batch size must be between 1 and 100.");
  }
  return limit;
}

export function parseEraseCollectorSubmissions(input: EraseCollectorSubmissionsInput) {
  const allowed = ["collectorId", "formId", "limit"];
  if (!isRecord(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new FormsError("INVALID_REQUEST", "Expected a collector erasure request.");
  }

  return {
    collectorId: requireToken(input.collectorId, "collector ID"),
    formId: input.formId === undefined ? undefined : requireId(input.formId),
    limit: erasureLimit(input.limit),
  };
}

export function parseEraseAbandonedDrafts(input: EraseAbandonedDraftsInput) {
  if (
    !isRecord(input) ||
    Object.keys(input).some(
      (key) => key !== "formId" && key !== "lastSavedBefore" && key !== "limit",
    )
  ) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Expected an activity cutoff and optional draft filters.",
    );
  }

  return {
    formId: input.formId === undefined ? undefined : requireId(input.formId),
    lastSavedBefore: requireTimestamp(input.lastSavedBefore),
    limit: erasureLimit(input.limit),
  };
}

export function parseEraseSubmissionBatch(input: EraseSubmissionBatchInput) {
  if (!isRecord(input)) throw new FormsError("INVALID_REQUEST", "Expected an erasure request.");

  const allowed = ["formId", "createdBefore", "all", "limit"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) {
    throw new FormsError("INVALID_REQUEST", "Unknown erasure selector.");
  }

  const formId = input.formId === undefined ? undefined : requireId(input.formId);
  const createdBefore =
    input.createdBefore === undefined ? undefined : requireTimestamp(input.createdBefore);
  const hasFilter = formId !== undefined || createdBefore !== undefined;
  if (input.all !== undefined) {
    if (input.all !== true || hasFilter) {
      throw new FormsError("INVALID_REQUEST", "Choose tenant erasure or a filtered batch.");
    }
  } else if (!hasFilter) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Supply an erasure filter or explicitly select the entire tenant.",
    );
  }

  return { formId, createdBefore, limit: erasureLimit(input.limit) };
}
