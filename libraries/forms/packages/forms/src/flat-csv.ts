import { isRecord, isRepeatItemId } from "@makerkit/forms-core";
import type { AnswerSelection } from "./export-answers.ts";
import type { SubmissionExportRow, SubmissionExportTarget } from "./export.ts";
import { FormsError } from "./errors.ts";

interface Columns {
  readonly path: readonly string[];
  readonly fields: readonly string[];
  readonly children: ReadonlyMap<string, Columns>;
}

function columns(selection: AnswerSelection, path: readonly string[]): Columns {
  const fields: string[] = [];
  const children = new Map<string, Columns>();
  for (const [id, child] of selection) {
    if (child) children.set(id, columns(child, [...path, id]));
    else fields.push(id);
  }
  return { path: Object.freeze(path), fields, children };
}

function quote(text: string) {
  return '"' + text.replaceAll('"', '""') + '"';
}

function cell(value: unknown): string {
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "string") {
    // Avoid interpreting respondent text as spreadsheet formulas.
    return /^[\s]*[=+@-]/.test(value) ? "'" + value : value;
  }
  if (Array.isArray(value) && value.every((entry) => typeof entry === "string"))
    return JSON.stringify(value);
  if (isRecord(value) && value.type === "custom") {
    if (typeof value.value === "string") return cell(value.value);
    return JSON.stringify(value.value);
  }
  // A selected scalar may be a repeat in an older revision. Never expand it implicitly.
  return "";
}

function line(cells: readonly string[]): string {
  return cells.map(quote).join(",") + "\r\n";
}

export function createFlatCsv(
  selection: AnswerSelection | undefined,
  target: SubmissionExportTarget,
) {
  if (!selection?.size) throw new FormsError("INVALID_REQUEST", "Select columns for flat CSV.");
  const root = columns(selection, []);
  if (root.children.size && typeof target.writeRepeat !== "function") {
    throw new FormsError("INVALID_REQUEST", "Provide a writer for repeat CSV streams.");
  }

  async function write(group: Columns, cells: readonly string[]) {
    target.signal?.throwIfAborted();
    if (!group.path.length) await target.write(line(cells));
    else await target.writeRepeat?.(group.path, line(cells));
  }

  async function headers(group: Columns = root): Promise<void> {
    const keys = ["submission_id", "revision_id"];
    for (let index = 0; index < group.path.length; index++)
      keys.push("item_id_" + (index + 1), "position_" + (index + 1));
    if (!group.path.length) keys.push("status", "created_at");
    await write(group, [...keys, ...group.fields.map((field) => "answer." + field)]);
    for (const child of group.children.values()) await headers(child);
  }

  async function emit(
    group: Columns,
    keys: string[],
    answers: Readonly<Record<string, unknown>>,
    metadata: string[],
  ): Promise<void> {
    const cells = group.fields.map((field) =>
      Object.hasOwn(answers, field) ? cell(answers[field]) : "",
    );
    await write(group, [...keys, ...metadata, ...cells]);
    for (const [id, child] of group.children) {
      const rows = answers[id];
      if (!Array.isArray(rows)) continue;
      for (const [position, row] of (rows as unknown[]).entries()) {
        if (!isRecord(row) || !isRepeatItemId(row.id) || !isRecord(row.values)) continue;
        await emit(child, [...keys, cell(row.id), String(position + 1)], row.values, []);
      }
    }
  }

  return {
    headers,
    writeRow(row: SubmissionExportRow) {
      return emit(root, [row.id, row.form.revisionId], row.answers, [row.status, row.createdAt]);
    },
  };
}
