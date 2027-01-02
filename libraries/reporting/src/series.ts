import { validateId } from "@makerkit/stack-kit";
import { checkObject, invalid, MAX_BUCKETS, ReportingError, tooMany } from "./errors.ts";

/** One pre-aggregated value for an exact bucket label. */
export interface SeriesCell<T> {
  at: string;
  value: T;
}

export interface AlignSeriesInput<T, Missing> {
  buckets: readonly string[];
  rows: readonly SeriesCell<T>[];
  /** For empty positions only. The same value is reused without cloning. */
  missing: Missing;
}

export interface WeightedCell extends SeriesCell<number | null> {
  /** Number of non-null observations represented by the mean. */
  weight: number;
}

export type SummaryInput = {
  buckets: readonly string[];
} & (
  | { aggregate: "count" | "sum"; rows: readonly SeriesCell<number>[] }
  | { aggregate: "avg"; rows: readonly WeightedCell[] }
);

export interface SeriesSummary {
  values: (number | null)[];
  total: number | null;
}

// Index once instead of scanning the cells again for every output label.
function indexRows<T extends SeriesCell<unknown>>(
  buckets: readonly string[],
  rows: readonly T[],
): Map<string, T> {
  if (!Array.isArray(buckets)) invalid("buckets", "expected_array");
  if (!Array.isArray(rows)) invalid("rows", "expected_array");
  if (buckets.length > MAX_BUCKETS || rows.length > MAX_BUCKETS) tooMany();

  const labels = new Set<string>();
  for (const label of buckets) {
    if (validateId(label)) invalid("buckets", "invalid_label");
    if (labels.has(label)) invalid("buckets", "duplicate_label");
    labels.add(label);
  }
  const cells = new Map<string, T>();
  for (const row of rows) {
    checkObject(row, "rows");
    if (validateId(row.at) || !labels.has(row.at)) invalid("rows.at", "unknown_label");
    if (cells.has(row.at)) invalid("rows.at", "duplicate_label");
    if (!Object.hasOwn(row, "value")) invalid("rows.value", "missing_value");
    cells.set(row.at, row);
  }
  return cells;
}

/** Preserve bucket order and exact values, including explicit nulls and large integers. */
export function alignSeries<T, Missing>(input: AlignSeriesInput<T, Missing>): (T | Missing)[] {
  checkObject(input);
  if (!Object.hasOwn(input, "missing")) invalid("missing", "missing_value");
  const { buckets, rows, missing } = input;
  const cells = indexRows(buckets, rows);
  return buckets.map((label) => {
    const cell = cells.get(label);
    return cell ? cell.value : missing;
  });
}

function overflow(): never {
  throw new ReportingError("NUMERIC_OVERFLOW", "The series exceeds the supported number range.");
}

function checkNumber(value: number): number {
  if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
    overflow();
  }
  return value;
}

/** Combine pre-aggregated buckets. For averages use each bucket's non-null sample count. */
export function summarizeSeries(input: SummaryInput): SeriesSummary {
  checkObject(input);
  const { aggregate, buckets, rows } = input;
  if (aggregate !== "count" && aggregate !== "sum" && aggregate !== "avg") {
    invalid("aggregate", "unknown_aggregate");
  }
  const cells = indexRows<SeriesCell<number> | WeightedCell>(buckets, rows);
  let whole = 0n;
  let fractions = 0;
  let correction = 0;
  let count = 0;
  let populated = 0;
  let last = 0;
  const values = buckets.map((label) => {
    const cell = cells.get(label);
    if (!cell) return aggregate === "avg" ? null : 0;
    const { value } = cell;
    let weight = 1;
    if (aggregate === "avg") {
      if (!("weight" in cell) || !Number.isSafeInteger(cell.weight) || cell.weight < 0) {
        invalid("rows.weight", "invalid_weight");
      }
      weight = cell.weight;
      if (weight === 0 && value === null) return null;
      if (weight === 0) invalid("rows.weight", "expected_positive_weight");
      count = checkNumber(count + weight);
    }
    if (value === null || !Number.isFinite(value)) invalid("rows.value", "expected_finite_number");
    if (aggregate === "count" && (value < 0 || !Number.isInteger(value))) {
      invalid("rows.value", "expected_nonnegative_integer");
    }

    // A safe integer times a safe weight can already lose digits before addition.
    const integer = Math.trunc(checkNumber(value));
    populated++;
    last = value;
    whole += BigInt(integer) * BigInt(weight);

    // Neumaier compensation for the fractional part of mixed measurements.
    const term = (value - integer) * weight;
    const next = fractions + term;
    correction +=
      Math.abs(fractions) >= Math.abs(term) ? fractions - next + term : term - next + fractions;
    fractions = next;
    return value;
  });
  if (aggregate === "avg" && populated < 2) return { values, total: populated ? last : null };

  // Carry before dividing, so a large numerator never has to fit in a number.
  const fraction = fractions + correction;
  const carry = Math.trunc(fraction);
  whole += BigInt(carry);
  const divisor = aggregate === "avg" ? BigInt(count) : 1n;
  // Test the exact whole portion and the sign of its residual before a
  // conversion to number can round a fractional overflow back into range.
  const limit = BigInt(Number.MAX_SAFE_INTEGER) * divisor;
  if (
    whole > limit ||
    whole < -limit ||
    (whole === limit && fraction > carry) ||
    (whole === -limit && fraction < carry)
  )
    overflow();
  const remainder = Number(whole % divisor) + (fraction - carry);
  const total = Number(whole / divisor) + remainder / Number(divisor);
  return { values, total: checkNumber(total) };
}
