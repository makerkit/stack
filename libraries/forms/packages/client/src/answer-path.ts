import type { Answers, RepeatItem } from "@makerkit/forms";

/** Alternating field and repeat row IDs. Can end in a field or a row. */
export type FormAnswerPath = readonly [string, ...string[]];
export type FormArrayNotation = "dot" | "bracket";

export function isAnswerFieldId(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) &&
    !Object.hasOwn(Object.prototype, id)
  );
}

function readRows(answers: Answers, field: string): readonly (RepeatItem | string)[] {
  const value = Object.hasOwn(answers, field) ? answers[field] : undefined;
  return Array.isArray(value) ? value : [];
}

function isRow(value: RepeatItem | string | undefined): value is RepeatItem {
  return typeof value === "object" && value !== null && typeof value.id === "string";
}

/** Resolve a stable path using the current row order. The leaf answer can be missing. */
export function resolveFormFieldName(
  answers: Answers,
  path: readonly string[],
  notation: FormArrayNotation,
): string | undefined {
  let values = answers;
  let name = "";

  for (let index = 0; index < path.length; index += 2) {
    const field = path[index];
    if (!field || !isAnswerFieldId(field)) return undefined;

    name = name ? `${name}.${field}` : field;
    const rowId = path[index + 1];
    if (rowId === undefined) return index + 1 === path.length ? name : undefined;

    const rows = readRows(values, field);
    const position = rows.findIndex((row) => isRow(row) && row.id === rowId);
    const row = rows[position];
    if (!isRow(row)) return undefined;

    name += notation === "dot" ? `.${position}` : `[${position}]`;
    if (index + 2 === path.length) return name;

    name += ".values";
    values = row.values;
  }
  return undefined;
}

/** Resolve an indexed name against the same current answers used to render the controls. */
export function resolveFormAnswerPath(
  answers: Answers,
  name: string,
  notation: FormArrayNotation,
): FormAnswerPath | undefined {
  const segments = name.split(".");
  const path: string[] = [];
  let values = answers;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] ?? "";
    const bracket = notation === "bracket" ? /^(\w[\w-]*)\[(0|[1-9]\d*)\]$/.exec(segment) : null;
    const field = bracket?.[1] ?? segment;
    if (!isAnswerFieldId(field)) return undefined;

    path.push(field);
    const position = bracket?.[2] ?? segments[index + 1];
    if (notation === "bracket" && !bracket) {
      if (index + 1 < segments.length) return undefined;
      break;
    }
    if (position === undefined) break;
    if (!/^(0|[1-9]\d*)$/.test(position)) return undefined;

    const row = readRows(values, field)[Number(position)];
    if (!isRow(row)) return undefined;
    path.push(row.id);

    if (notation === "dot") index += 1;
    if (index + 1 === segments.length) break;
    if (segments[index + 1] !== "values" || index + 2 >= segments.length) return undefined;

    index += 1;
    values = row.values;
  }

  const [root, ...rest] = path;
  return root ? [root, ...rest] : undefined;
}
