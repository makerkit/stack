import {
  compileCondition,
  type Condition,
  type Field,
  type Group,
  type Operator,
} from "@makerkit/views";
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
  | { type: "boolean"; read: (record: T) => boolean | null }
  | {
      type: "date" | "dateTime";
      read: (record: T) => Date | string | null;
      now?: Date;
      zone?: string;
      weekStart?: number;
    }
  | { type: "tags" | "multi"; read: (record: T) => readonly string[] | null };

/** Bind a computed fact or compile a permitted operation into a pure predicate. */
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
  if (value && typeof value === "object" && "then" in value && typeof value.then === "function") {
    void Promise.resolve(value).catch(() => undefined);
    return evaluationFailed();
  }
  return value;
}

export interface Evaluation {
  facts: Map<string, unknown>;
  explain?: (field: string, operator: Operator, matched: boolean) => void;
}

type Test<T> = (record: T, context: Evaluation) => boolean;

function bind<T>(field: RuleField<T>, condition: Condition, path: string): Test<T> {
  if (field.compile !== undefined) {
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

  const { type, read } = field;
  if (typeof read !== "function" || (type as string) === "json") invalid(path, "reader");
  const numeric = type === "number" || type === "currency" || type === "percentage";
  // validateGroup already ran the authorized decoder. Views owns the comparison,
  // while Rules keeps its stricter decimal reader contract for existing policies.
  const compare = compileCondition(
    condition,
    { ...field, validateValue: undefined },
    type === "date" || type === "dateTime"
      ? { now: field.now, zone: field.zone, weekStart: field.weekStart }
      : {},
  );
  return (record, { facts }) => {
    if (!facts.has(condition.field)) {
      const value = synchronous(read(record));
      if (value !== null && numeric) {
        if (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER)
          evaluationFailed();
        if (!["string", "bigint", "number"].includes(typeof value)) evaluationFailed();
        const text = String(value);
        if (text.length > 512 || !/^-?\d+(?:\.\d+)?$/u.test(text)) evaluationFailed();
      }
      if (value !== null && (type === "tags" || type === "multi")) {
        if (!Array.isArray(value) || value.length > 1000) evaluationFailed();
        for (const item of value) if (typeof item !== "string") evaluationFailed();
      }
      facts.set(condition.field, value);
    }
    return compare(facts.get(condition.field));
  };
}

export function compileGroup<T>(
  group: Group,
  fields: Readonly<Record<string, RuleField<T>>>,
  path: string,
  exhaustive: boolean,
): Test<T> {
  if (!group.rules.length) invalid(path, "empty");
  const tests = group.rules.map((child): Test<T> => {
    if ("rules" in child) return compileGroup(child, fields, path, exhaustive);
    const test = bind(fields[child.field]!, child, path);
    return (record, context) => {
      const matched = test(record, context);
      context.explain?.(child.field, child.operator, matched);
      return matched;
    };
  });
  const all = group.match === "all";
  return (record, context) => {
    let result = all;
    for (const test of tests) {
      if (test(record, context) !== all) {
        result = !all;
        if (!exhaustive) break;
      }
    }
    return result;
  };
}
