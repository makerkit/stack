import { hasOnly, isFieldId, isRecord, isScalarAnswer } from "./fields.ts";
import type { AnswerValue, Checked, Issue, ScalarAnswer } from "./fields.ts";
import type { AnswerCheck } from "./checks.ts";
import type { RepeatChildField } from "./repeat.ts";

const MAX_UNIQUE_KEYS = 10;

export interface RepeatUniqueKey {
  readonly id: string;
  /** The direct scalar fields that together identify a row. */
  readonly fields: readonly string[];
}

function parseKeyFields(
  input: unknown,
  fields: ReadonlyMap<string, RepeatChildField>,
  path: readonly string[],
): Checked<readonly string[]> {
  if (!Array.isArray(input) || input.length === 0 || input.length > fields.size) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }

  const ids = new Set<string>();
  for (const [index, id] of (input as unknown[]).entries()) {
    const fieldPath = [...path, String(index)];
    if (!isFieldId(id)) return { ok: false, issues: [{ code: "invalid", path: fieldPath }] };
    if (ids.has(id)) return { ok: false, issues: [{ code: "duplicate", path: fieldPath }] };

    const field = fields.get(id);
    if (!field) return { ok: false, issues: [{ code: "unknown_field", path: fieldPath }] };
    if (
      field.type === "repeat" ||
      field.type === "custom" ||
      field.type === "attachment" ||
      field.type === "multi_choice" ||
      field.type === "multi_lookup"
    ) {
      return { ok: false, issues: [{ code: "invalid", path: fieldPath }] };
    }

    ids.add(id);
  }
  return { ok: true, value: [...ids] };
}

export function parseRepeatUniqueKeys(
  input: unknown,
  fields: readonly RepeatChildField[],
  checks: readonly AnswerCheck[],
  path: readonly string[],
): Checked<readonly RepeatUniqueKey[]> {
  if (!Array.isArray(input) || input.length > MAX_UNIQUE_KEYS) {
    return { ok: false, issues: [{ code: "invalid", path }] };
  }

  const ids = new Set(checks.map((check) => check.id));
  const byId = new Map(fields.map((field) => [field.id, field]));
  const keys: RepeatUniqueKey[] = [];
  for (const [index, raw] of (input as unknown[]).entries()) {
    const keyPath = [...path, String(index)];
    if (!isRecord(raw) || !isFieldId(raw.id) || !hasOnly(raw, ["id", "fields"])) {
      return { ok: false, issues: [{ code: "invalid", path: keyPath }] };
    }
    if (ids.has(raw.id)) {
      return { ok: false, issues: [{ code: "duplicate", path: [...keyPath, "id"] }] };
    }

    const parsed = parseKeyFields(raw.fields, byId, [...keyPath, "fields"]);
    if (!parsed.ok) return parsed;

    ids.add(raw.id);
    keys.push({ id: raw.id, fields: parsed.value });
  }
  return { ok: true, value: keys };
}

export interface RepeatUniqueRow {
  readonly id: string;
  readonly answers: ReadonlyMap<string, AnswerValue>;
}

function rowIdentity(fields: readonly string[], row: RepeatUniqueRow): string | undefined {
  const values: ScalarAnswer[] = [];
  for (const field of fields) {
    const value = row.answers.get(field);
    if (!isScalarAnswer(value) || (typeof value === "string" && !value.trim())) return undefined;
    values.push(value);
  }

  return JSON.stringify(values);
}

export function appendRepeatUniqueIssues(
  keys: readonly RepeatUniqueKey[],
  rows: readonly RepeatUniqueRow[],
  path: readonly string[],
  issues: Issue[],
): void {
  for (const key of keys) {
    const rowsByIdentity = new Map<string, string[]>();
    for (const row of rows) {
      const identity = rowIdentity(key.fields, row);
      if (identity === undefined) continue;

      const matchingRows = rowsByIdentity.get(identity);
      if (matchingRows) matchingRows.push(row.id);
      else rowsByIdentity.set(identity, [row.id]);
    }

    const field = key.fields.length === 1 ? key.fields[0] : undefined;
    for (const matchingRows of rowsByIdentity.values()) {
      if (matchingRows.length < 2) continue;

      for (const id of matchingRows) {
        const issuePath = field ? [...path, id, field] : [...path, id];
        issues.push({ code: "check_failed", path: issuePath, checkId: key.id });
      }
    }
  }
}
