import { DataExportsError } from "./errors.ts";

/** One CSV value. `null` becomes an empty unquoted field, `""` an empty quoted one. */
export type CsvCell = string | number | bigint | boolean | null;
/** One CSV record. */
export type CsvRow = readonly CsvCell[];

/**
 * How text cells that a spreadsheet would evaluate as formulas are written.
 *
 * - `"prefix"` (default) writes them with a leading `'`, following the OWASP guidance on CSV
 *   injection. Strict numbers such as `-5` or `+1.5e3` are left alone.
 * - `"none"` writes every value verbatim. Use it only when the file is never opened in a
 *   spreadsheet, or when the values cannot be attacker-controlled.
 */
export type FormulaEscaping = "prefix" | "none";

/** The byte limit of one stored part, matching the `octet_length` check in the schema. */
export const maxPartBytes = 1_048_576;

const textEncoder = new TextEncoder();

/** Text that a spreadsheet would evaluate as a formula, or that starts with a control character. */
const formulaPrefix = /^(?:\s*[=+\-@]|[\t\r\n])/;
/** A plain decimal number; spreadsheets read it as a number, not a formula. */
const strictNumber = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Internal: an `INVALID_PAGE` error. */
export function invalidPage(reason: string): DataExportsError {
  return new DataExportsError("INVALID_PAGE", "readPage returned an invalid page.", {
    details: { reason },
  });
}

function needsPrefix(value: string): boolean {
  return formulaPrefix.test(value) && !strictNumber.test(value);
}

function csvCell(cell: CsvCell, escaping: FormulaEscaping): string {
  if (cell === null) return "";
  const kind = typeof cell;
  if (
    (kind !== "string" && kind !== "number" && kind !== "bigint" && kind !== "boolean") ||
    (kind === "number" && !Number.isFinite(cell))
  ) {
    throw invalidPage("invalid_cell");
  }
  const value = String(cell);
  if (value.includes("\0") || !value.isWellFormed()) throw invalidPage("invalid_text");
  const literal =
    kind === "string" && escaping === "prefix" && needsPrefix(value) ? `'${value}` : value;
  return `"${literal.replaceAll('"', '""')}"`;
}

/** Renders one CSV record terminated by CRLF. */
export function csvRow(cells: CsvRow, escaping: FormulaEscaping): string {
  // Array.from visits holes, which must fail validation just like explicit undefined.
  return `${Array.from(cells, (cell) => csvCell(cell, escaping)).join(",")}\r\n`;
}

/** Renders a page of rows as one CSV batch that fits in a stored part. */
export function csvBatch(
  rows: readonly CsvRow[],
  columnCount: number,
  escaping: FormulaEscaping,
): string {
  let text = "";
  let bytes = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columnCount) throw invalidPage("column_count");
    const line = csvRow(row, escaping);
    bytes += textEncoder.encode(line).length;
    if (bytes > maxPartBytes) {
      throw new DataExportsError("PAGE_TOO_LARGE", "The page renders to more than 1 MiB of CSV.", {
        details: { maxBytes: maxPartBytes },
      });
    }
    text += line;
  }
  return text;
}
