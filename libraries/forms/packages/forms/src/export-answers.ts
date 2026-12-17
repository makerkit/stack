import {
  isFieldId,
  isRecord,
  isRepeatItemId,
  isScalarAnswer,
  MAX_ANSWER_SLOTS,
  MAX_REPEAT_DEPTH,
  MAX_REPEAT_ITEMS,
  parseCustomAnswer,
  parseLookupIds,
} from "@makerkit/forms-core";
import type { Answers, AnswerValue, RepeatItem } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";

export type AnswerSelection = Map<string, AnswerSelection | null>;

export type ExportAnswerPath = string | readonly string[];

function addPath(selection: AnswerSelection, path: readonly string[]): void {
  let branch = selection;
  for (const [index, id] of path.entries()) {
    const child = branch.get(id);
    if (child === null || (child && index === path.length - 1)) {
      throw new FormsError("INVALID_REQUEST", "Export answer paths must be distinct leaves.");
    }
    if (index === path.length - 1) {
      branch.set(id, null);
      continue;
    }

    const nested = child ?? new Map();
    branch.set(id, nested);
    branch = nested;
  }
}

export function parseAnswerSelection(input: unknown): AnswerSelection | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > MAX_ANSWER_SLOTS) {
    throw new FormsError("INVALID_REQUEST", "Expected a bounded list of export answer paths.");
  }

  const selection: AnswerSelection = new Map();
  for (const raw of input as unknown[]) {
    const path = typeof raw === "string" ? [raw] : raw;
    if (!Array.isArray(path) || path.length === 0 || path.length > MAX_REPEAT_DEPTH + 1) {
      throw new FormsError("INVALID_REQUEST", "Invalid export answer path.");
    }
    const ids: unknown[] = [...path];
    if (!ids.every(isFieldId)) {
      throw new FormsError("INVALID_REQUEST", "Invalid export answer path.");
    }
    addPath(selection, ids);
  }
  return selection;
}

function projectLeaf(value: unknown): AnswerValue | undefined {
  if (isScalarAnswer(value)) return value;
  if (Array.isArray(value)) return parseLookupIds(value) ?? undefined;
  return parseCustomAnswer(value) ?? undefined;
}

function projectRepeat(value: unknown, selection: AnswerSelection): AnswerValue | undefined {
  if (!Array.isArray(value) || value.length > MAX_REPEAT_ITEMS) return undefined;

  const rows: RepeatItem[] = [];
  for (const row of value as unknown[]) {
    if (!isRecord(row) || !isRepeatItemId(row.id) || !isRecord(row.values)) continue;

    const values = projectExportAnswers(row.values, selection);
    if (Object.keys(values).length > 0) rows.push({ id: row.id, values });
  }
  return rows.length > 0 ? rows : undefined;
}

export function projectExportAnswers(
  answers: Readonly<Record<string, unknown>>,
  selection: AnswerSelection,
): Answers {
  const entries: [string, AnswerValue][] = [];
  for (const [key, child] of selection) {
    if (!Object.hasOwn(answers, key)) continue;
    const value = answers[key];
    const selected = child ? projectRepeat(value, child) : projectLeaf(value);
    if (selected !== undefined) entries.push([key, selected]);
  }
  return Object.fromEntries(entries);
}
