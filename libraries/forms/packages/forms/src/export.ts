import { createFlatCsv } from "./flat-csv.ts";
import { isRecord, projectRespondentDefinition } from "@makerkit/forms-core";
import type { Answers, ContextValues, Definition, PrivateScores } from "@makerkit/forms-core";
import { FormsError } from "./errors.ts";
import { parseAnswerSelection, projectExportAnswers } from "./export-answers.ts";
import type { ExportAnswerPath } from "./export-answers.ts";
import { parseSubmissionFilters } from "./review.ts";
import type { SubmissionFilters, SubmissionQuery, SubmissionSummary } from "./review.ts";
import type { FormsSession } from "./store.ts";
import type { PublishedRef } from "./types.ts";
import { definitionOf, notFound } from "./validation.ts";

export interface SubmissionExportRow extends SubmissionSummary {
  readonly version: number;
  readonly answers: Answers;
  readonly context?: ContextValues;
  readonly privateScores?: PrivateScores;
}

export interface SubmissionExportInput extends SubmissionFilters {
  readonly answerPaths?: readonly ExportAnswerPath[];
  readonly includeContext?: boolean;
  readonly includePrivateScores?: boolean;
}

export interface SubmissionExportRevision {
  readonly form: PublishedRef;
  readonly definition: Definition;
}

export interface SubmissionExportTarget {
  readonly format: "csv" | "ndjson" | "flat_csv";
  writeRepeat?(groupPath: readonly string[], chunk: string): void | Promise<void>;
  readonly batchSize?: number;
  /** PostgreSQL page budget for projected data, with a single-row exception. */
  readonly maxBatchBytes?: number;
  readonly signal?: AbortSignal;
  write(chunk: string): void | Promise<void>;
  /** Receive each pinned respondent definition before rows that reference it. */
  writeRevision?(revision: SubmissionExportRevision): void | Promise<void>;
}

export interface SubmissionExportProjection {
  readonly includeContext: boolean;
  readonly includePrivateScores: boolean;
  readonly answerRootFields?: readonly string[];
}

const filterKeys = [
  "formId",
  "status",
  "revisionId",
  "createdFrom",
  "createdBefore",
  "finalizedFrom",
  "finalizedBefore",
  "outcomeId",
  "checkpointStepId",
  "answers",
  "repeatAnswers",
  "anyAnswers",
  "answerPaths",
  "includeContext",
  "includePrivateScores",
];

export function parseExport(input: SubmissionExportInput, target: SubmissionExportTarget) {
  if (!isRecord(input) || Object.keys(input).some((key) => !filterKeys.includes(key))) {
    throw new FormsError("INVALID_REQUEST", "Unknown submission export options.");
  }
  if (
    !target ||
    typeof target.write !== "function" ||
    (target.format !== "csv" && target.format !== "ndjson" && target.format !== "flat_csv")
  ) {
    throw new FormsError("INVALID_REQUEST", "Supply a CSV or NDJSON export target.");
  }
  if (target.writeRevision !== undefined && typeof target.writeRevision !== "function") {
    throw new FormsError("INVALID_REQUEST", "Invalid export revision writer.");
  }

  const batchSize = target.batchSize === undefined ? 25 : target.batchSize;
  if (
    typeof batchSize !== "number" ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 100
  ) {
    throw new FormsError("INVALID_REQUEST", "Export batch size must be between 1 and 100.");
  }
  const { maxBatchBytes } = target;
  if (
    maxBatchBytes !== undefined &&
    (typeof maxBatchBytes !== "number" || !Number.isSafeInteger(maxBatchBytes) || maxBatchBytes < 1)
  ) {
    throw new FormsError(
      "INVALID_REQUEST",
      "Expected an export page budget in positive whole bytes.",
    );
  }

  if (input.includeContext !== undefined && typeof input.includeContext !== "boolean") {
    throw new FormsError("INVALID_REQUEST", "Invalid context export option.");
  }
  if (input.includePrivateScores !== undefined && typeof input.includePrivateScores !== "boolean") {
    throw new FormsError("INVALID_REQUEST", "Invalid private score export option.");
  }

  const answerSelection = parseAnswerSelection(input.answerPaths);
  if (target.format === "flat_csv" && (input.includeContext || input.includePrivateScores)) {
    throw new FormsError("INVALID_REQUEST", "Flat CSV accepts only explicit answer columns.");
  }
  return {
    batchSize,
    maxBatchBytes,
    filters: parseSubmissionFilters(input),
    answerSelection,
    projection: {
      includeContext: input.includeContext === true,
      includePrivateScores: input.includePrivateScores === true,
      ...(answerSelection && { answerRootFields: [...answerSelection.keys()] }),
    },
  };
}

const csvHeader = [
  "submission_id",
  "form_id",
  "revision_id",
  "version",
  "status",
  "created_at",
  "outcome_id",
  "answers",
  "context",
  "private_scores",
];

function exportHeader(format: SubmissionExportTarget["format"]): string {
  return format === "csv" ? csvHeader.join(",") + "\r\n" : "";
}

function csvCell(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

function encodeExportRow(
  row: SubmissionExportRow,
  format: SubmissionExportTarget["format"],
  query: ReturnType<typeof parseExport>,
): string {
  const { projection, answerSelection } = query;
  const selected: SubmissionExportRow = {
    id: row.id,
    form: { id: row.form.id, revisionId: row.form.revisionId },
    version: row.version,
    status: row.status,
    createdAt: row.createdAt,
    answers: answerSelection ? projectExportAnswers(row.answers, answerSelection) : row.answers,
    ...(row.outcomeId !== undefined && { outcomeId: row.outcomeId }),
    ...(projection.includeContext && row.context !== undefined && { context: row.context }),
    ...(projection.includePrivateScores &&
      row.privateScores !== undefined && {
        privateScores: row.privateScores,
      }),
  };
  if (format === "ndjson") return JSON.stringify(selected) + "\n";

  const cells = [
    selected.id,
    selected.form.id,
    selected.form.revisionId,
    String(selected.version),
    selected.status,
    selected.createdAt,
    selected.outcomeId ?? "",
    JSON.stringify(selected.answers),
    selected.context === undefined ? "" : JSON.stringify(selected.context),
    selected.privateScores === undefined ? "" : JSON.stringify(selected.privateScores),
  ];
  return cells.map(csvCell).join(",") + "\r\n";
}

async function writePinnedRevision<Tx>(
  snapshot: FormsSession<Tx>,
  tenantId: string,
  row: SubmissionExportRow,
  written: Set<string>,
  target: SubmissionExportTarget,
): Promise<void> {
  const id = row.form.revisionId;
  if (!target.writeRevision || written.has(id)) return;

  const revision = await snapshot.readRevision(tenantId, row.form, false);
  target.signal?.throwIfAborted();
  if (!revision) notFound();

  const definition = definitionOf(revision.definition, true);
  await target.writeRevision({
    form: revision.ref,
    definition: projectRespondentDefinition(definition),
  });
  written.add(id);
}

export async function streamSubmissionExport<Tx>(
  snapshot: FormsSession<Tx>,
  tenantId: string,
  query: ReturnType<typeof parseExport>,
  target: SubmissionExportTarget,
): Promise<{ count: number }> {
  const { filters, batchSize, maxBatchBytes, projection } = query;
  const { format, signal } = target;
  const written = target.writeRevision ? new Set<string>() : undefined;
  let count = 0;
  let after: SubmissionQuery["after"] = null;
  const flat = format === "flat_csv" ? createFlatCsv(query.answerSelection, target) : undefined;
  if (flat) await flat.headers();
  const header = exportHeader(format);
  if (header) await target.write(header);

  for (;;) {
    signal?.throwIfAborted();
    const rows = await snapshot.listSubmissionsForExport(
      tenantId,
      {
        filters,
        after,
        limit: batchSize,
        ...(maxBatchBytes !== undefined && { maxBatchBytes }),
      },
      projection,
    );
    signal?.throwIfAborted();
    const last = rows.at(-1);
    if (!last) return { count };

    for (const row of rows) {
      if (written) await writePinnedRevision(snapshot, tenantId, row, written, target);
      signal?.throwIfAborted();
      if (flat) await flat.writeRow(row);
      else await target.write(encodeExportRow(row, format, query));
      signal?.throwIfAborted();
    }
    count += rows.length;

    // A store can return a short page when adding the next row would exceed its byte budget.
    after = { id: last.id, createdAt: last.createdAt };
  }
}
