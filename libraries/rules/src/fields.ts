import type { Condition, Field, Group, Operator } from "@makerkit/views";
import { evaluationFailed, invalid } from "./errors.ts";

type Predicate<T> = (record: T) => boolean;

type Reader<T> =
  | {
      type: "text" | "enum" | "select" | "status" | "user" | "relation";
      read: (record: T) => string | null;
    }
  | {
      type: "number" | "currency" | "percentage";
      read: (record: T) => string | number | bigint | null;
    }
  | { type: "boolean"; read: (record: T) => boolean | null };

/** Bind a scalar reader or compile an explicitly permitted operation into a pure predicate. */
export type RuleField<T> = Field &
  (
    | (Reader<T> & { compile?: never })
    | {
        operators: readonly Operator[];
        compile: (
          condition: Readonly<Omit<Condition, "values">> & { readonly values: readonly string[] },
        ) => Predicate<T>;
        read?: never;
      }
  );

function synchronous<T>(value: T): T {
  if (value instanceof Promise) {
    // A JavaScript callback may be async by mistake. Refuse it synchronously
    // and consume any later rejection so it cannot terminate the worker.
    void value.catch(() => undefined);
    return evaluationFailed();
  }
  return value;
}

interface Decimal {
  units: bigint;
  scale: bigint;
}

function decimal(value: unknown): Decimal {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) evaluationFailed();
  } else if (typeof value !== "string" && typeof value !== "bigint") {
    evaluationFailed();
  }
  const text = String(value);
  if (text.length > 512 || !/^-?\d+(?:\.\d+)?$/u.test(text)) evaluationFailed();
  const [whole, fraction = ""] = text.split(".");
  return { units: BigInt(whole! + fraction), scale: 10n ** BigInt(fraction.length) };
}

function compare(a: Decimal, b: Decimal): bigint {
  return a.units * b.scale - b.units * a.scale;
}

function numeric(op: Operator, values: readonly string[]) {
  const lower = decimal(values[0]);
  const upper = values.length === 2 ? decimal(values[1]) : lower;
  return (current: Decimal) => {
    const order = compare(current, lower);
    switch (op) {
      case "eq":
        return order === 0n;
      case "neq":
        return order !== 0n;
      case "gt":
        return order > 0n;
      case "gte":
        return order >= 0n;
      case "lt":
        return order < 0n;
      case "lte":
        return order <= 0n;
      case "between":
        return order >= 0n && compare(current, upper) <= 0n;
      default:
        return evaluationFailed();
    }
  };
}

function compileScalar<T>(
  field: Reader<T>,
  { operator: op, values }: Condition,
  path: string,
): Predicate<T> {
  const { type, read } = field;
  if (typeof read !== "function") invalid(path, "reader");
  const isNumber = type === "number" || type === "currency" || type === "percentage";
  if (
    !isNumber &&
    type !== "boolean" &&
    !["text", "enum", "select", "status", "user", "relation"].includes(type)
  ) {
    invalid(path, "custom_compiler_required");
  }
  const compareNumber = isNumber && values.length ? numeric(op, values) : undefined;
  const text = type === "text";
  const needle = text ? values[0]?.toLowerCase() : values[0];
  return (record) => {
    const value = synchronous(read(record));
    if (value === null) return op === "empty" || op === "isNull";
    // Check the reader contract before even a presence test can select the rule.
    if (isNumber) {
      const current = decimal(value);
      return compareNumber ? compareNumber(current) : op === "notNull" || op === "notEmpty";
    }
    if (type === "boolean") {
      if (typeof value !== "boolean") return evaluationFailed();
      if (op === "isNull" || op === "notNull") return op === "notNull";
      return value === (op === "eq" ? needle === "true" : op === "true");
    }
    if (typeof value !== "string") return evaluationFailed();
    if (op === "isNull" || op === "notNull") return op === "notNull";
    if (op === "empty") return value === "";
    if (op === "notEmpty") return value !== "";
    const actual = text ? value.toLowerCase() : value;
    switch (op) {
      case "eq":
        return actual === needle;
      case "neq":
        return actual !== needle;
      case "contains":
        return actual.includes(needle!);
      case "notContains":
        return !actual.includes(needle!);
      case "startsWith":
        return actual.startsWith(needle!);
      case "endsWith":
        return actual.endsWith(needle!);
      case "in":
        return values.includes(actual);
      case "notIn":
        return !values.includes(actual);
      default:
        return evaluationFailed();
    }
  };
}

function compileCondition<T>(
  condition: Condition,
  field: RuleField<T>,
  path: string,
): Predicate<T> {
  if (field.compile === undefined) return compileScalar(field, condition, path);
  if (field.read !== undefined || !Array.isArray(field.operators)) invalid(path, "binding");
  Object.freeze(condition.values);
  const test = synchronous(field.compile(Object.freeze(condition)));
  if (typeof test !== "function") invalid(path, "predicate");
  return (record) => {
    const matches = synchronous(test(record));
    if (typeof matches !== "boolean") return evaluationFailed();
    return matches;
  };
}

export function compileGroup<T>(
  group: Group,
  fields: Readonly<Record<string, RuleField<T>>>,
  path: string,
): Predicate<T> {
  if (!group.rules.length) invalid(path, "empty");
  const tests = group.rules.map((child) =>
    "rules" in child
      ? compileGroup(child, fields, path)
      : compileCondition(child, fields[child.field]!, path),
  );
  return group.match === "all"
    ? (record) => tests.every((test) => test(record))
    : (record) => tests.some((test) => test(record));
}
