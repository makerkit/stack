import { validateId } from "@makerkit/stack-kit";
import { ident, isSqlFragment, sql, type SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { checkObject, invalid, ReportingError, tooMany } from "./errors.ts";

export type Metric = {
  /** Empty sums, minima, maxima, averages and percentiles. Counts are always zero on empty input. */
  missing: "zero" | "null";
  /** Decimal returns PostgreSQL numeric text. Number permits floating point conversion. */
  precision: "decimal" | "number";
  /** Optional rounding in PostgreSQL before transport, from zero to 18 places. */
  scale?: number;
} & (
  | { kind: "count" }
  | { kind: "distinct" | "sum" | "avg" | "min" | "max"; column: string }
  | { kind: "ratio"; numerator: string; denominator: string }
  | { kind: "percentile"; column: string; quantile: number }
);

export interface ReportOptions {
  executor: SqlExecutor;
  tenantId: string;
  /** Host SELECT including row permissions and all application filters. One row per source ID. */
  source: SqlFragment;
  columns: { tenantId: string; id: string; time: string };
  dimensions?: Readonly<Record<string, string>>;
  metrics: Readonly<Record<string, Metric>>;
}

export interface ReportQuery {
  start: Date;
  end: Date;
  metric: string;
  dimension?: string;
  /** Maximum groups, default 100, hard maximum 1000. The entire result is refused on overflow. */
  limit?: number;
}

export interface DrillPage {
  ids: string[];
  next: string | null;
}

export interface ReportCell {
  group: string | null;
  value: string | number | null;
  /** Read contributing source IDs against the same filters and current permissions. */
  drillDown(page?: { after?: string; limit?: number }): Promise<DrillPage>;
}

export interface PostgresReport {
  query(input: ReportQuery): Promise<ReportCell[]>;
}

function field(name: string) {
  if (validateId(name) || new TextEncoder().encode(name).length > 63) invalid("column", "invalid");
  return ident("facts", name);
}

function aggregate(metric: Metric): { value: SqlFragment; included: SqlFragment } {
  switch (metric.kind) {
    case "count":
      return { value: sql`count(*)`, included: sql`TRUE` };
    case "ratio": {
      const numerator = field(metric.numerator);
      const denominator = field(metric.denominator);
      const included = sql`${numerator} IS NOT NULL AND ${denominator} IS NOT NULL`;
      return {
        value: sql`(sum(${numerator}::numeric) FILTER (WHERE ${included})
                 / nullif(sum(${denominator}::numeric) FILTER (WHERE ${included}), 0))`,
        included,
      };
    }
    case "distinct":
    case "sum":
    case "avg":
    case "min":
    case "max":
    case "percentile": {
      const col = field(metric.column);
      const included = sql`${col} IS NOT NULL`;
      switch (metric.kind) {
        case "distinct":
          return { value: sql`count(DISTINCT ${col})`, included };
        case "sum":
          return { value: sql`sum(${col}::numeric)`, included };
        case "avg":
          return { value: sql`avg(${col}::numeric)`, included };
        case "min":
          return { value: sql`min(${col}::numeric)`, included };
        case "max":
          return { value: sql`max(${col}::numeric)`, included };
        case "percentile": {
          const q = metric.quantile;
          if (!Number.isFinite(q) || q < 0 || q > 1) invalid("quantile", "range");
          return {
            value: sql`percentile_disc(${q}::float8) WITHIN GROUP (ORDER BY ${col}::numeric)`,
            included,
          };
        }
      }
    }
    default:
      return invalid("metric", "unknown");
  }
}

function bindMetric(metric: Metric) {
  checkObject(metric, "metric");
  const { precision, scale, missing } = metric;
  if (precision !== "decimal" && precision !== "number") invalid("precision", "unknown");
  if (missing !== "zero" && missing !== "null") invalid("missing", "unknown");
  if (scale !== undefined && (!Number.isInteger(scale) || scale < 0 || scale > 18))
    invalid("scale", "range");
  const { value, included } = aggregate(metric);
  // A zero denominator is undefined, distinct from an empty selection.
  const observed =
    missing === "zero"
      ? sql`CASE WHEN count(*) FILTER (WHERE ${included})=0 THEN 0 ELSE ${value} END`
      : value;
  return {
    expression: scale === undefined ? observed : sql`round((${observed})::numeric,${scale}::int)`,
    included,
    decode(raw: string | null) {
      if (raw === null) return null;
      if (!/^-?\d+(?:\.\d+)?$/u.test(raw)) overflow();
      if (precision === "decimal") return raw;
      // A fractional overflow can round down to MAX_SAFE_INTEGER during conversion.
      const [whole, fraction = ""] = raw.split(".");
      const magnitude = Math.abs(Number(whole));
      if (
        magnitude > Number.MAX_SAFE_INTEGER ||
        (magnitude === Number.MAX_SAFE_INTEGER && /[1-9]/u.test(fraction))
      )
        overflow();
      return Number(raw);
    },
  };
}

function overflow(): never {
  throw new ReportingError("NUMERIC_OVERFLOW", "Metric is outside the supported number range.");
}

function take(value: number) {
  if (!Number.isInteger(value) || value < 1 || value > 1000) invalid("limit", "range");
  return value;
}

function time(value: Date): string {
  if (
    !(value instanceof Date) ||
    !Number.isFinite(value.getTime()) ||
    value.getUTCFullYear() < 1 ||
    value.getUTCFullYear() > 9999
  )
    invalid("time", "range");
  return value.toISOString();
}

function catalog<T, Bound>(input: Readonly<Record<string, T>>, bind: (value: T) => Bound) {
  checkObject(input, "catalog");
  const entries = Object.entries(input);
  if (entries.length > 100) invalid("catalog", "limit");
  const map = new Map<string, Bound>();
  for (const [id, value] of entries) {
    if (validateId(id)) invalid("catalog", "invalid_key");
    map.set(id, bind(value));
  }
  return map;
}

async function drill(
  executor: SqlExecutor,
  selection: SqlFragment,
  id: SqlFragment,
  page: { after?: string; limit?: number } = {},
): Promise<DrillPage> {
  checkObject(page, "page");
  const { after, limit = 100 } = page;
  take(limit);
  if (after !== undefined && validateId(after)) invalid("after", "invalid");
  const key = sql`${id}::text COLLATE "C"`;
  const next = after === undefined ? sql`` : sql`AND ${key} > ${after}`;
  const query = sql`SELECT ${key} AS id ${selection} ${next} ORDER BY 1 LIMIT ${limit + 1}`;
  const { rows } = await executor.query<{ id: string }>(query.text, query.values);
  const ids = rows.map(({ id }) => {
    if (validateId(id)) invalid("source", "invalid_id");
    return id;
  });
  return { ids: ids.slice(0, limit), next: ids.length > limit ? ids[limit - 1]! : null };
}

/** Bind one authorized relation. Filters, window, dimension and contribution criteria survive drill-down. */
export function createPostgresReport(options: ReportOptions): PostgresReport {
  checkObject(options);
  const { tenantId, executor, source, columns, dimensions = {}, metrics } = options;
  if (validateId(tenantId)) invalid("tenantId", "invalid");
  if (typeof executor?.query !== "function" || !isSqlFragment(source)) invalid("source", "invalid");
  checkObject(columns, "columns");
  const rowId = field(columns.id);
  const timestamp = field(columns.time);
  let pinned: SqlFragment;
  try {
    // The filter inputs stay fixed. The database evaluates the policy again at drill-down.
    pinned = new SqlFragment([...source.segments], structuredClone(source.values));
  } catch {
    return invalid("source", "parameters");
  }
  const from = sql`FROM (${pinned}) AS facts WHERE ${field(columns.tenantId)} = ${tenantId}`;
  const groups = catalog(dimensions, field);
  const measures = catalog(metrics, bindMetric);
  return {
    async query(input) {
      checkObject(input);
      const { metric, dimension, limit = 100 } = input;
      const measure = measures.get(metric);
      if (!measure) invalid("metric", "unavailable");
      const group = dimension === undefined ? null : groups.get(dimension);
      if (group === undefined) invalid("dimension", "unavailable");
      const start = time(input.start);
      const end = time(input.end);
      if (start >= end) invalid("range", "empty");
      take(limit);
      const window = sql`${from} AND ${timestamp} >= ${start}::timestamptz AND ${timestamp} < ${end}::timestamptz`;
      const label = group ? sql`${group}::text COLLATE "C"` : sql`NULL::text`;
      const grouping = group ? sql`GROUP BY 1 ORDER BY 1 NULLS FIRST` : sql``;
      const query = sql`SELECT ${label} AS label, (${measure.expression})::text AS value
        ${window} ${grouping} LIMIT ${limit + 1}`;
      const { rows } = await executor.query<{ label: string | null; value: string | null }>(
        query.text,
        query.values,
      );
      if (rows.length > limit) tooMany();
      return rows.map(({ label: key, value }) => {
        const predicate = group ? sql`AND ${label} IS NOT DISTINCT FROM ${key}::text` : sql``;
        const selection = sql`${window} AND (${measure.included}) ${predicate}`;
        return {
          group: key,
          value: measure.decode(value),
          drillDown: (page) => drill(executor, selection, rowId, page),
        };
      });
    },
  };
}
