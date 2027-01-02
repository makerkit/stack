import type { Condition } from "./index.ts";
import { invalid } from "./errors.ts";
import { validateGroup } from "./validate.ts";

type Decimal = { n: bigint; d: bigint };
const bad = (): never => invalid("reader", "value");

export function decimal(value: unknown, shift = 0) {
  if (typeof value !== "number" && typeof value !== "string" && typeof value !== "bigint")
    return bad();
  const raw = String(value);
  if (raw.length > 512) return bad();
  const match = /^(-?\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/iu.exec(raw);
  if (!match || (match[3] !== undefined && typeof value !== "number")) return bad();
  const fraction = match[2] ?? "";
  const digits = fraction.length - shift - Number(match[3] ?? 0);
  return {
    n: BigInt(match[1]! + fraction) * 10n ** BigInt(Math.max(-digits, 0)),
    d: 10n ** BigInt(Math.max(digits, 0)),
  };
}
function numericTest({ operator, values }: Condition, shift = 0) {
  if (!Number.isInteger(shift) || shift < 0 || shift > 18) invalid("minorDigits", "range");
  const lo = decimal(values[0], shift);
  const hi = values[1] ? decimal(values[1], shift) : lo;
  return (x: Decimal) => {
    const a = x.n * lo.d - lo.n * x.d;
    switch (operator) {
      case "eq":
        return a === 0n;
      case "neq":
        return a !== 0n;
      case "lt":
        return a < 0n;
      case "lte":
        return a <= 0n;
      case "gt":
        return a > 0n;
      case "gte":
        return a >= 0n;
      case "between":
        return a >= 0n && x.n * hi.d <= hi.n * x.d;
      default:
        return bad();
    }
  };
}

export function numeric(condition: Condition, shift = 0) {
  const test = numericTest(condition, shift);
  return (value: unknown) => test(decimal(value));
}

type Operation = "eq" | "neq" | "lt" | "lte" | "gt" | "gte" | "between";
type Aggregation = "count" | "sum" | "avg" | "min" | "max";

export function threshold(measure: Aggregation, operator: Operation, values: readonly string[]) {
  if (
    !["sum", "count", "avg", "min", "max"].includes(measure) ||
    !["eq", "neq", "lt", "lte", "gt", "gte", "between"].includes(operator)
  ) {
    invalid("aggregate", "unknown");
  }
  const group = validateGroup(
    { match: "all", rules: [{ field: "result", operator, values }] },
    { fields: { result: { type: "number" } } },
  );
  const term = group.rules[0] as Condition;
  if (measure === "count" && term.values.some((v) => !/^\d+$/u.test(v)))
    invalid("count", "integer");
  return term;
}

/** Decimal denominators are powers of ten, so the larger is already a common multiple. */
function plus(x: Decimal, y: Decimal): Decimal {
  const d = x.d > y.d ? x.d : y.d;
  return { n: x.n * (d / x.d) + y.n * (d / y.d), d };
}

export interface NumericAggregate {
  /** Null observations are absent. For count pass one for each qualifying record. */
  add(value: number | null): void;
  matches(): boolean;
}

/** Compare decimal totals and means exactly, using the decimal representation of each number. */
export function numericAggregate(
  measure: Aggregation,
  operator: Operation,
  values: readonly string[],
): NumericAggregate {
  return accumulator(measure, threshold(measure, operator, values))();
}

export function accumulator(measure: Aggregation, condition: Condition) {
  const accept = numericTest(condition);
  return (): NumericAggregate => {
    let count = 0;
    let current: Decimal = { n: 0n, d: 1n };
    return {
      add(value) {
        if (value === null) return;
        if (!Number.isFinite(value) || count >= 1_000_000) invalid("aggregate", "observation");
        count++;
        if (measure === "count") return;
        const x = decimal(value);
        if (measure === "sum" || measure === "avg") current = plus(current, x);
        else if (
          count === 1 ||
          (measure === "min"
            ? x.n * current.d < current.n * x.d
            : x.n * current.d > current.n * x.d)
        )
          current = x;
      },
      matches() {
        if (measure === "count") return accept({ n: BigInt(count), d: 1n });
        if (!count) return false;
        return accept(measure === "avg" ? { n: current.n, d: current.d * BigInt(count) } : current);
      },
    };
  };
}
