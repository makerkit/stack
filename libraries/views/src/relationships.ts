import type { Condition, Relationship } from "./index.ts";
import { compilePredicate, type PredicateOptions } from "./predicate.ts";
import { invalid } from "./errors.ts";
import { accumulator, threshold } from "./numeric.ts";

/** A host binds one authorized association. Never infer table joins from input. */
export function comparison(rule: Relationship): Condition | undefined {
  if (!rule || typeof rule !== "object" || !Object.hasOwn(rule, "where"))
    return invalid("relationship", "shape");
  const { match } = rule;
  const quantifier = match === "some" || match === "none" || match === "every";
  const expected = quantifier
    ? ["match", "where"]
    : ["match", "where", "operator", "values", ...(match === "count" ? [] : ["field"])];
  if (
    Object.keys(rule).length !== expected.length ||
    !expected.every((key) => Object.hasOwn(rule, key))
  )
    invalid("relationship", "shape");
  if (quantifier) return;
  if (
    !["count", "sum", "avg", "min", "max"].includes(rule.match) ||
    !("operator" in rule) ||
    !["lt", "gt", "lte", "gte", "eq", "neq", "between"].includes(rule.operator)
  )
    return invalid("relationship", "operation");
  if (rule.match !== "count" && typeof rule.field !== "string") invalid("relationship", "field");
  return threshold(rule.match, rule.operator, rule.values);
}
export function relationshipLimits(budget = 100, match: Relationship["match"]) {
  const cost = match === "some" || match === "none" ? 5 : 10;
  if (!Number.isSafeInteger(budget) || budget < cost || budget > 1000000)
    invalid("relationship", "budget");
  return budget - cost;
}

/** The input must contain only children visible to this caller. An empty set satisfies every. */
export function compileRelationship<Row, Key extends string = string>(
  rule: Relationship<Key>,
  options: PredicateOptions<Row> & {
    measures?: Readonly<Record<Key, (row: Row) => number | null>>;
    maxRows?: number;
  },
): (children: readonly Row[]) => boolean {
  const compare = comparison(rule);
  const match = rule.match;
  const field = "field" in rule ? rule.field : undefined;
  const read =
    field !== undefined && options.measures && Object.hasOwn(options.measures, field)
      ? options.measures[field]
      : undefined;
  if (field !== undefined && typeof read !== "function") invalid("relationship", "measure");
  const test = compilePredicate(rule.where, {
    ...options,
    limits: { ...options.limits, cost: relationshipLimits(options.limits?.cost, match) },
  });
  const create = compare && "operator" in rule ? accumulator(rule.match, compare) : undefined;
  const max = options.maxRows ?? 10000;
  if (!Number.isSafeInteger(max) || max < 1 || max > 1000000) invalid("relationship", "limit");
  return (rows) => {
    if (!Array.isArray(rows) || rows.length > max) return invalid("relationship", "limit");
    for (let index = 0; index < rows.length; index++) {
      if (!Object.hasOwn(rows, index)) invalid("relationship", "sparse");
    }
    if (match === "some") return rows.some(test);
    if (match === "none") return !rows.some(test);
    if (match === "every") return rows.every(test);
    const result = create!();
    for (const row of rows) {
      if (!test(row)) continue;
      try {
        const value = read ? read(row) : 1;
        if ((value as unknown) instanceof Promise)
          void Promise.resolve(value).catch(() => undefined);
        result.add(value);
      } catch {
        return invalid("measure", "invalid");
      }
    }
    return result.matches();
  };
}
