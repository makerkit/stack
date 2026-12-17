import type { JsonObject } from "@makerkit/stack-kit";
import { assertId } from "@makerkit/stack-kit";
import { csvRecords } from "./csv.ts";
import { orderEntities } from "./definition.ts";
import { ImportsError, invalidId, invalidInput } from "./errors.ts";
import type { RowInput, RunStore, StoredRow } from "./run-store.ts";
import type { CsvSource, Diagnostic, EntityMapping, ImportDefinition } from "./types.ts";

type StagedRow = Pick<StoredRow, "ordinal" | "entity" | "key" | "file" | "row" | "input">;

// Flush staged rows by count or by text size, whichever comes first, to bound each insert.
const insertBatchRows = 250;
const insertBatchText = 1_000_000;
const maxExternalKeyLength = 256;

export async function stageFiles(
  store: RunStore,
  definition: ImportDefinition,
  sources: readonly CsvSource[],
) {
  const order = orderEntities(definition);
  assertSources(sources, order);

  // Ordinals run across all files in dependency order, so parents stage before children.
  let ordinal = 0;
  for (const entity of order) {
    const mapping = definition.entities[entity]!;
    for (const [index, source] of sources.entries()) {
      if (source.entity !== entity) continue;
      ordinal = await stageSource(store, mapping, source, index, ordinal);
    }
  }
  return { rows: ordinal };
}

function assertSources(sources: readonly CsvSource[], entities: readonly string[]) {
  if (!Array.isArray(sources) || !sources.length) throw invalidInput("sources", "empty");
  const files = new Set<string>();
  for (const [index, source] of sources.entries()) {
    assertId(source.file, `sources[${index}].file`, invalidId);
    if (files.has(source.file)) throw invalidInput(`sources[${index}].file`, "duplicate");
    if (!entities.includes(source.entity)) {
      throw invalidInput(`sources[${index}].entity`, "unknown_entity");
    }
    files.add(source.file);
  }
}

function invalidHeader(source: number, reason: string, column?: string) {
  // Column names come from the definition, not from the file, so they are safe to report.
  const details: JsonObject =
    column === undefined ? { source, reason } : { source, reason, column };
  return new ImportsError("CSV_HEADER_INVALID", `CSV header is invalid: ${reason}.`, { details });
}

/** Stages one CSV file and returns the last ordinal it used. */
async function stageSource(
  store: RunStore,
  mapping: EntityMapping,
  source: CsvSource,
  index: number,
  lastOrdinal: number,
) {
  let ordinal = lastOrdinal;
  let header: string[] | undefined;
  let row = 1;
  let batch: StagedRow[] = [];
  let batchText = 0;

  for await (const cells of csvRecords(source.bytes, index)) {
    if (!header) {
      header = cells;
      assertHeader(header, mapping, index);
      continue;
    }

    const { key, input } = readRow(mapping, header, cells);
    ordinal++;
    row++;
    batch.push({ ordinal, entity: source.entity, key, file: source.file, row, input });
    batchText += cells.reduce((length, cell) => length + cell.length, 0);
    if (batch.length === insertBatchRows || batchText >= insertBatchText) {
      await store.insert(batch);
      batch = [];
      batchText = 0;
    }
  }

  if (!header) throw invalidHeader(index, "missing");
  if (batch.length) await store.insert(batch);
  return ordinal;
}

function assertHeader(header: readonly string[], mapping: EntityMapping, source: number) {
  if (new Set(header).size !== header.length) throw invalidHeader(source, "duplicate_column");
  const required = [
    mapping.externalKey,
    ...Object.values(mapping.columns),
    ...Object.values(mapping.links ?? {}).map((link) => link.column),
  ];
  for (const column of required) {
    if (!header.includes(column)) throw invalidHeader(source, "missing_column", column);
  }
}

function readRow(mapping: EntityMapping, header: readonly string[], cells: readonly string[]) {
  const raw = Object.fromEntries(header.map((field, index) => [field, cells[index] ?? ""]));
  const key = raw[mapping.externalKey]!.trim();
  const values = Object.fromEntries(
    Object.entries(mapping.columns).map(([field, column]) => [field, raw[column]!]),
  );
  const links = Object.fromEntries(
    Object.entries(mapping.links ?? {}).map(([field, link]) => [
      field,
      { entity: link.entity, key: raw[link.column]!.trim() },
    ]),
  );

  const input: RowInput = { values, links };
  const problem = rowProblem(mapping, key, cells.length === header.length);
  if (problem) input.problem = problem;
  // An oversized key is rejected, so it is not stored.
  return { key: key.length <= maxExternalKeyLength ? key : "", input };
}

function rowProblem(
  mapping: EntityMapping,
  key: string,
  matchesHeader: boolean,
): Diagnostic | undefined {
  if (!matchesHeader) return { code: "COLUMN_COUNT" };
  if (!key) return { code: "MISSING_EXTERNAL_KEY", field: mapping.externalKey };
  if (key.length > maxExternalKeyLength) {
    return { code: "EXTERNAL_KEY_TOO_LONG", field: mapping.externalKey };
  }
  return undefined;
}
