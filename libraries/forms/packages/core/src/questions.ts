import type { CustomField, CustomFieldExtension, JsonValue } from "./custom.ts";
import { hasOnly, isFieldId, isRecord, isWellFormedText } from "./fields.ts";
import { FORMS_LIMITS } from "./limits.ts";

type Item = { readonly id: string; readonly label: string };
type RankingConfig = { readonly options: readonly Item[]; readonly count?: number };
type MatrixConfig = { readonly rows: readonly Item[]; readonly columns: readonly Item[] };

function items(input: unknown, minimum: number, maximum: number): input is readonly Item[] {
  if (!Array.isArray(input) || input.length < minimum || input.length > maximum) return false;
  const seen = new Set<string>();
  for (const item of input as unknown[]) {
    if (
      !isRecord(item) ||
      !hasOnly(item, ["id", "label"]) ||
      !isFieldId(item.id) ||
      seen.has(item.id)
    )
      return false;
    if (
      typeof item.label !== "string" ||
      !item.label.trim() ||
      item.label.length > 200 ||
      !isWellFormedText(item.label)
    )
      return false;
    seen.add(item.id);
  }
  return true;
}

function rankingConfig(config: JsonValue): config is RankingConfig {
  if (
    !isRecord(config) ||
    !hasOnly(config, ["options", "count"]) ||
    !items(config.options, 2, FORMS_LIMITS.choiceOptions)
  )
    return false;
  const { count } = config;
  return (
    count === undefined ||
    (typeof count === "number" &&
      Number.isInteger(count) &&
      count >= 1 &&
      count <= config.options.length)
  );
}

function matrixConfig(config: JsonValue): config is MatrixConfig {
  return (
    isRecord(config) &&
    hasOnly(config, ["rows", "columns"]) &&
    items(config.rows, 1, 40) &&
    items(config.columns, 2, 20)
  );
}

/** Describe partial draft values. Completion is checked when leaving the step. */
export function surveyValueSchema(field: CustomField): JsonValue | undefined {
  const { config, extension, version } = field;
  if (version !== 1 || field.projection) return;
  if (extension === "ranking" && rankingConfig(config)) {
    return {
      type: "array",
      uniqueItems: true,
      maxItems: config.count ?? config.options.length,
      items: { type: "string", enum: config.options.map((option) => option.id) },
    };
  }
  if (extension === "matrix" && matrixConfig(config)) {
    const columns = config.columns.map((column) => column.id);
    const properties: Record<string, JsonValue> = {};
    for (const row of config.rows) properties[row.id] = { type: "string", enum: columns };
    return { type: "object", additionalProperties: false, properties };
  }
}

const invalid = { ok: false, reason: "invalid_selection" } as const;

const ranking: CustomFieldExtension = {
  id: "ranking",
  version: 1,
  validateConfig: rankingConfig,
  normalize({ value, config }) {
    if (!rankingConfig(config) || !Array.isArray(value)) return invalid;
    const options = new Set(config.options.map((option) => option.id));
    if (value.length > (config.count ?? options.size)) return invalid;
    for (const id of value as unknown[]) {
      if (typeof id !== "string" || !options.delete(id)) return invalid;
    }
    // Multi-choice normalizes order. Here position is part of the answer.
    return { ok: true, value };
  },
  isComplete({ value, config }) {
    return (
      rankingConfig(config) &&
      Array.isArray(value) &&
      value.length === (config.count ?? config.options.length)
    );
  },
};

const matrix: CustomFieldExtension = {
  id: "matrix",
  version: 1,
  validateConfig: matrixConfig,
  normalize({ value, config }) {
    if (!matrixConfig(config) || !isRecord(value)) return invalid;
    const rows = new Set(config.rows.map((row) => row.id));
    const columns = new Set(config.columns.map((column) => column.id));
    for (const [row, column] of Object.entries(value)) {
      if (!rows.has(row) || typeof column !== "string" || !columns.has(column)) return invalid;
    }
    return { ok: true, value };
  },
  isComplete({ value, config }) {
    return (
      matrixConfig(config) &&
      isRecord(value) &&
      config.rows.every((row) => Object.hasOwn(value, row.id))
    );
  },
};

/** Opt in on both the service and local evaluators. */
export const surveyFields: readonly CustomFieldExtension[] = Object.freeze([
  Object.freeze(ranking),
  Object.freeze(matrix),
]);

type Header = { readonly id: string; readonly label: string; readonly required?: boolean };

/** Author ordinary fields with the same constraints on every client and the server. */
export const questions = Object.freeze({
  nps<const H extends Header>(header: H) {
    return { ...header, type: "number", constraints: { min: 0, max: 10, integer: true } } as const;
  },
  opinionScale<const H extends Header>(header: H, min: number, max: number) {
    return { ...header, type: "number", constraints: { min, max, integer: true } } as const;
  },
  consent<const H extends Pick<Header, "id" | "label">>(header: H) {
    return {
      ...header,
      type: "boolean",
      required: true,
      constraints: { mustBeTrue: true },
    } as const;
  },
  signature<const H extends Header>(header: H) {
    return { ...header, type: "attachment", maxFiles: 1 } as const;
  },
  ranking<const H extends Header, const C extends RankingConfig>(header: H, config: C) {
    return { ...header, type: "custom", extension: "ranking", version: 1, config } as const;
  },
  matrix<const H extends Header, const C extends MatrixConfig>(header: H, config: C) {
    return { ...header, type: "custom", extension: "matrix", version: 1, config } as const;
  },
});
