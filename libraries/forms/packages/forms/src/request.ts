import {
  isFieldId,
  isRecord,
  isScalarAnswer,
  isWellFormedText,
  MAX_FIELDS,
  MAX_CONTEXT_FIELDS,
  MAX_ANSWER_SLOTS,
  MAX_REPEAT_NODES,
  parseRepeatItems,
  parseLookupIds,
  parseSelection,
  parseCustomAnswer,
} from "@makerkit/forms-core";
import type {
  AnswerValue,
  ContextValues,
  FieldAnswer,
  SpendAnswerBudget,
} from "@makerkit/forms-core";
import { assertDistinctGroupEdits, parseItemChanges } from "./repeat-changes.ts";
import { FormsError } from "./errors.ts";
import type { PreviewProgressRequest, RepeatItemChange, SubmitRequest } from "./types.ts";

export type ParsedChanges = {
  readonly set: Readonly<Record<string, AnswerValue>>;
  readonly clear: readonly string[];
  readonly items: readonly RepeatItemChange[];
};

export type ParsedCollectionInput = ParsedChanges & {
  readonly target:
    | { readonly kind: "new"; readonly id: string; readonly revisionId: string }
    | { readonly kind: "draft"; readonly id: string; readonly version: number };
};

export type ParsedRequest = ParsedCollectionInput & {
  readonly key: string;
  readonly requestExpiresAt?: number;
  readonly intent: SubmitRequest["intent"];
  readonly checkpointStepId?: string;
  readonly expectedPreviewToken?: string;
  readonly amendsSubmissionId?: string;
};

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export function requireToken(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 200 ||
    !isWellFormedText(value) ||
    hasControlCharacter(value)
  ) {
    throw new FormsError("INVALID_REQUEST", `Invalid ${label}.`);
  }
  return value;
}

export function requireId(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new FormsError("INVALID_REQUEST", "Expected a UUID reference.");
  }
  return value.toLowerCase();
}

export function requireVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new FormsError("INVALID_REQUEST", "Expected a positive revision counter.");
  }
  return value;
}

function answerBudget(): SpendAnswerBudget {
  let answerCount = 0;
  let repeatNodes = 0;
  return (kind) => {
    if (kind === "answer") answerCount += 1;
    else repeatNodes += 1;

    if (answerCount > MAX_ANSWER_SLOTS) {
      throw new FormsError("INVALID_ANSWERS", "Too many submitted answers.");
    }
    if (repeatNodes > MAX_REPEAT_NODES) {
      throw new FormsError("INVALID_ANSWERS", "Too many repeated items.");
    }
  };
}

function parseAnswerValue(key: string, answer: unknown, spend: SpendAnswerBudget): AnswerValue {
  if (isScalarAnswer(answer)) {
    spend("answer");
    return answer;
  }

  if (Array.isArray(answer)) {
    const selection = parseLookupIds(answer);
    if (selection && selection.length > 0) {
      spend("answer");
      return selection;
    }

    const items = parseRepeatItems(answer, [key], spend);
    if (!items.ok) throw new FormsError("INVALID_ANSWERS", "Invalid answer.", items.issues);
    return items.value;
  }

  const custom = parseCustomAnswer(answer);
  if (!custom) {
    throw new FormsError("INVALID_ANSWERS", "Invalid answer.", [{ code: "invalid", path: [key] }]);
  }
  spend("answer");
  return custom;
}

function parseValues(
  value: unknown,
  spend: SpendAnswerBudget,
): Readonly<Record<string, AnswerValue>> {
  if (!isRecord(value) || Object.keys(value).length > MAX_FIELDS) {
    throw new FormsError("INVALID_REQUEST", "Expected a bounded answer object.");
  }
  const entries: [string, AnswerValue][] = [];

  for (const [key, answer] of Object.entries(value)) {
    if (!isFieldId(key)) {
      throw new FormsError("INVALID_ANSWERS", "Invalid field ID.", [
        { code: "invalid", path: [key] },
      ]);
    }

    entries.push([key, parseAnswerValue(key, answer, spend)]);
  }
  entries.sort(([left], [right]) => {
    if (left < right) return -1;
    if (left > right) return 1;
    return 0;
  });
  return Object.fromEntries(entries);
}

function hasOnly(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function parseChanges(input: unknown): ParsedChanges {
  const changes = input === undefined ? {} : input;
  if (!isRecord(changes) || !hasOnly(changes, ["set", "clear", "items"])) {
    throw new FormsError("INVALID_REQUEST", "Expected set, clear, or item changes.");
  }

  const spend = answerBudget();
  const set = changes.set === undefined ? {} : parseValues(changes.set, spend);
  const clear = changes.clear === undefined ? [] : changes.clear;
  if (!Array.isArray(clear) || clear.length > MAX_FIELDS || !clear.every(isFieldId)) {
    throw new FormsError("INVALID_REQUEST", "Invalid clear list.");
  }
  if (new Set(clear).size !== clear.length || clear.some((id: string) => Object.hasOwn(set, id))) {
    throw new FormsError("INVALID_REQUEST", "Each field can be changed only once.");
  }

  const items = parseItemChanges(changes.items, spend);
  assertDistinctGroupEdits(items, set, clear);

  return { set, clear: [...clear].sort(), items };
}

function parseNewCollection(
  form: Record<string, unknown>,
  answers: unknown,
): ParsedCollectionInput {
  return {
    target: {
      kind: "new",
      id: requireId(form.id),
      revisionId: requireId(form.revisionId),
    },
    set: parseValues(answers, answerBudget()),
    clear: [],
    items: [],
  };
}

function parseDraftCollection(
  submission: Record<string, unknown>,
  changes: unknown,
): ParsedCollectionInput {
  const parsed = parseChanges(changes);
  return {
    target: {
      kind: "draft",
      id: requireId(submission.id),
      version: requireVersion(submission.version),
    },
    ...parsed,
  };
}

export function parsePreviewRequest(input: PreviewProgressRequest): ParsedCollectionInput {
  if (!isRecord(input)) throw new FormsError("INVALID_REQUEST", "Expected a preview request.");

  if (
    isRecord(input.form) &&
    hasOnly(input, ["form", "answers"]) &&
    hasOnly(input.form, ["id", "revisionId"])
  ) {
    return parseNewCollection(input.form, input.answers);
  }
  if (
    isRecord(input.submission) &&
    hasOnly(input, ["submission", "changes"]) &&
    hasOnly(input.submission, ["id", "version"])
  ) {
    return parseDraftCollection(input.submission, input.changes);
  }

  throw new FormsError("INVALID_REQUEST", "Supply one published form or draft reference.");
}

export function parseRequest(input: SubmitRequest): ParsedRequest {
  if (!isRecord(input) || (input.intent !== "save" && input.intent !== "finalize")) {
    throw new FormsError("INVALID_REQUEST", "Expected save or finalize intent.");
  }
  const { intent, checkpointStepId, amendsSubmissionId, requestExpiresAt, expectedPreviewToken } =
    input;
  if (checkpointStepId !== undefined && (intent !== "save" || !isFieldId(checkpointStepId))) {
    throw new FormsError("INVALID_REQUEST", "A checkpoint requires a save and a valid step ID.");
  }

  const checkpoint = checkpointStepId === undefined ? {} : { checkpointStepId };
  if (
    requestExpiresAt !== undefined &&
    (typeof requestExpiresAt !== "number" ||
      !Number.isSafeInteger(requestExpiresAt) ||
      requestExpiresAt < 1)
  ) {
    throw new FormsError("INVALID_REQUEST", "Expected an expiry in Unix milliseconds.");
  }
  const command = { ...(requestExpiresAt !== undefined && { requestExpiresAt }), ...checkpoint };
  const key = requireToken(input.idempotencyKey, "idempotency key");

  if (
    isRecord(input.form) &&
    hasOnly(input, [
      "form",
      "answers",
      "intent",
      "idempotencyKey",
      "requestExpiresAt",
      "checkpointStepId",
      "amendsSubmissionId",
    ]) &&
    hasOnly(input.form, ["id", "revisionId"])
  ) {
    return {
      key,
      intent,
      ...command,
      ...(amendsSubmissionId !== undefined && {
        amendsSubmissionId: requireId(amendsSubmissionId),
      }),
      ...parseNewCollection(input.form, input.answers),
    };
  }

  if (
    !isRecord(input.submission) ||
    !hasOnly(input, [
      "submission",
      "changes",
      "intent",
      "idempotencyKey",
      "requestExpiresAt",
      "checkpointStepId",
      "expectedPreviewToken",
    ]) ||
    !hasOnly(input.submission, ["id", "version"])
  ) {
    throw new FormsError("INVALID_REQUEST", "Supply one published form or draft reference.");
  }

  if (
    expectedPreviewToken !== undefined &&
    (intent !== "finalize" ||
      typeof expectedPreviewToken !== "string" ||
      !/^[a-f0-9]{64}$/.test(expectedPreviewToken))
  ) {
    throw new FormsError("INVALID_REQUEST", "Expected a valid finalization preview token.");
  }

  return {
    key,
    intent,
    ...command,
    ...(expectedPreviewToken !== undefined && { expectedPreviewToken }),
    ...parseDraftCollection(input.submission, input.changes),
  };
}

/**
 * Checks an untrusted value, such as a parsed JSON body, against the submit command
 * shape and returns it typed. `submit` runs the same check again, so this only moves the
 * refusal earlier: answers are still validated against the pinned revision there.
 *
 * @throws `FormsError` `INVALID_REQUEST` or `INVALID_ANSWERS`.
 */
export function parseSubmitRequest(value: unknown): SubmitRequest {
  parseRequest(value as SubmitRequest);
  return value as SubmitRequest;
}

export function parseSubmissionContext(
  raw: unknown,
  kind: ParsedRequest["target"]["kind"],
): ContextValues {
  if (raw === undefined) return {};
  if (kind !== "new") {
    throw new FormsError("INVALID_CONTEXT", "Supply context only when starting a submission.");
  }
  if (!isRecord(raw) || Object.keys(raw).length > MAX_CONTEXT_FIELDS) {
    throw new FormsError("INVALID_CONTEXT", "Expected a bounded context object.");
  }

  const entries: [string, FieldAnswer][] = [];
  for (const key of Object.keys(raw).sort()) {
    if (!isFieldId(key)) throw new FormsError("INVALID_CONTEXT", "Invalid context field ID.");

    const value = raw[key];
    if (isScalarAnswer(value)) {
      entries.push([key, value]);
      continue;
    }

    const selection = parseSelection(value);
    if (!selection) {
      throw new FormsError("INVALID_CONTEXT", "Invalid context value.", [
        { code: "invalid_type", path: ["context", key] },
      ]);
    }
    entries.push([key, selection]);
  }
  return Object.freeze(Object.fromEntries(entries));
}
