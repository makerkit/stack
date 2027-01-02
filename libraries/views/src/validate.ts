import { periods, validDay, validInstant } from "./dates.ts";
import { invalid } from "./errors.ts";
import type {
  Condition,
  Definition,
  Field,
  FieldType,
  FilterOptions,
  Group,
  Query,
  QueryOptions,
} from "./index.ts";

const flags = ["isNull", "notNull", "empty", "notEmpty"] as const;
const choices = ["eq", "neq", "in", "notIn", ...flags] as const;
const multiple = ["any", "all", "none", ...flags] as const;
const numeric = ["eq", "neq", "gt", "gte", "lt", "lte", "between", ...flags] as const;
const days = ["during", "on", "before", "after", "between", ...flags] as const;
const instants = ["atInstant", "beforeInstant", "afterInstant", "betweenInstants"] as const;
const operators = {
  text: ["contains", "notContains", "startsWith", "endsWith", "eq", "neq", ...flags],
  number: numeric,
  currency: numeric,
  percentage: numeric,
  boolean: ["eq", "true", "false", "isNull", "notNull"],
  relation: choices,
  user: choices,
  status: choices,
  select: choices,
  enum: choices,
  tags: multiple,
  multi: multiple,
  date: days,
  dateTime: [...days, ...instants],
  json: ["hasKey", "containsText", "isNull", "notNull"],
} as const satisfies Record<FieldType, readonly string[]>;

export type Operator = (typeof operators)[FieldType][number];

function record(raw: unknown, keys: readonly string[]): asserts raw is Record<string, unknown> {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).some((k) => !keys.includes(k)) ||
    keys.some((k) => !Object.hasOwn(raw, k))
  ) {
    invalid("view", "shape");
  }
}

function text(raw: unknown, max = 512) {
  if (typeof raw !== "string" || raw.length > max || !raw.isWellFormed() || raw.includes("\0"))
    invalid("value", "text");
  return raw;
}

export function isNumeric(type: FieldType) {
  return type === "number" || type === "currency" || type === "percentage";
}

/** A saved definition cannot carry deferred validation or a pending layout. */
function decode<T>(path: string, read: () => T): T {
  try {
    const value = read();
    if (value && typeof value === "object" && "then" in value && typeof value.then === "function") {
      void Promise.resolve(value).catch(() => undefined);
    } else {
      return value;
    }
  } catch {
    // Host errors can contain the raw value. Return only a stable refusal.
  }
  invalid(path, "invalid");
}

function checkValue(raw: unknown, field: Field, op: string) {
  const value = text(raw);
  if (!value || (field.values && !field.values.includes(value))) invalid("value", "unavailable");
  if (field.type === "boolean" && value !== "true" && value !== "false")
    invalid("value", "boolean");
  if (isNumeric(field.type) && !/^-?\d+(?:\.\d+)?$/u.test(value)) invalid("value", "number");
  if (field.type === "date" || field.type === "dateTime") {
    if (instants.some((item) => item === op)) {
      if (!validInstant(value)) invalid("value", "instant");
    } else if (op === "during") {
      if (
        !(
          field.periods &&
          Object.hasOwn(field.periods, value) &&
          typeof field.periods[value] === "function"
        ) &&
        !periods.some((token) => token === value)
      )
        invalid("value", "period");
    } else if (!validDay(value)) invalid("value", "day");
  }
  if (field.validateValue && decode("value", () => field.validateValue!(value)) !== true)
    invalid("value", "unavailable");
  return value;
}

function checkOrder(field: Field, op: string, first: string, last: string) {
  if (op === "betweenInstants") return Date.parse(first) <= Date.parse(last);
  if (!isNumeric(field.type)) return first <= last;
  const parts = (value: string) => value.split(".")[1] ?? "";
  const scale = Math.max(parts(first).length, parts(last).length);
  const scaled = (value: string) => BigInt(value.split(".")[0]! + parts(value).padEnd(scale, "0"));
  return scaled(first) <= scaled(last);
}

function checkArity(op: string, size: number) {
  if (flags.some((item) => item === op) || op === "true" || op === "false") return size === 0;
  if (["any", "all", "none", "in", "notIn"].includes(op)) return size > 0 && size <= 50;
  if (op === "between" || op === "betweenInstants") return size === 2;
  return size === 1;
}

function condition(raw: unknown, { fields }: FilterOptions): Condition {
  record(raw, ["field", "operator", "values"]);
  const id = text(raw.field);
  const field = Object.hasOwn(fields, id) ? fields[id] : undefined;
  if (
    !field ||
    typeof field.type !== "string" ||
    !Object.hasOwn(operators, field.type) ||
    (field.disabled !== undefined && field.disabled !== false) ||
    (field.operators !== undefined && !Array.isArray(field.operators)) ||
    (field.values !== undefined && !Array.isArray(field.values)) ||
    (field.validateValue !== undefined && typeof field.validateValue !== "function")
  )
    invalid("field", "unavailable");
  const name = text(raw.operator);
  const op = operators[field.type].find((item) => item === name);
  if (!op || (field.operators && !field.operators.includes(op))) invalid("operator", "unavailable");
  if (!Array.isArray(raw.values) || !checkArity(op, raw.values.length)) invalid("values", "arity");
  const values = Array.from(raw.values, (value: unknown) => checkValue(value, field, op));
  if (
    (op === "between" || op === "betweenInstants") &&
    !checkOrder(field, op, values[0]!, values[1]!)
  )
    invalid("values", "reversed");
  return { field: id, operator: op, values };
}

/** A root all group can be empty. Never discard an invalid branch. */
export function validateGroup(raw: unknown, options: FilterOptions): Group {
  const max = options.limits?.conditions ?? 30;
  const depth = options.limits?.depth ?? 3;
  if (
    !Number.isInteger(max) ||
    max < 0 ||
    max > 100 ||
    !Number.isInteger(depth) ||
    depth < 0 ||
    depth > 6
  )
    invalid("limits", "range");
  let count = 0;
  let budget = options.limits?.cost ?? 1_000_000;
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > 1_000_000)
    invalid("limits", "budget");
  function visit(input: unknown, level: number): Group {
    if (level > depth) invalid("group", "depth");
    record(input, ["match", "rules"]);
    const { match, rules } = input;
    if (
      !Array.isArray(rules) ||
      rules.length > max ||
      (match !== "all" && match !== "any") ||
      (!rules.length && (level > 0 || match === "any"))
    )
      invalid("group", "invalid");
    return {
      match,
      rules: Array.from(rules, (rule: unknown) => {
        if (rule && typeof rule === "object" && Object.hasOwn(rule, "rules"))
          return visit(rule, level + 1);
        if (++count > max) invalid("group", "limit");
        const parsed = condition(rule, options);
        const op = parsed.operator;
        const weight =
          op === "containsText"
            ? 10
            : 1 + Number(["contains", "notContains", "endsWith"].includes(op)) * 4;
        budget -= weight + Math.max(0, parsed.values.length - 1);
        if (budget < 0) invalid("group", "budget");
        return parsed;
      }),
    };
  }
  return visit(raw, 0);
}

export function validateQuery(raw: unknown, options: QueryOptions): Query {
  record(raw, ["version", "search", "scope", "where", "sort"]);
  if (raw.version !== 1) invalid("version", "unsupported");
  const search = text(raw.search);
  const scope = text(raw.scope, 128);
  if (search.trim() && options.allowSearch !== true) invalid("search", "unavailable");
  if (scope && (!Array.isArray(options.scopes) || !options.scopes.includes(scope)))
    invalid("scope", "unavailable");
  if (!Array.isArray(raw.sort) || raw.sort.length > 10) invalid("sort", "invalid");
  const seen = new Set<string>();
  const sort = Array.from(raw.sort, (item: unknown) => {
    record(item, ["id", "desc"]);
    const id = text(item.id);
    if (
      !Array.isArray(options.sortKeys) ||
      !options.sortKeys.includes(id) ||
      typeof item.desc !== "boolean" ||
      seen.has(id)
    )
      invalid("sort", "unavailable");
    seen.add(id);
    return { id, desc: item.desc };
  });
  const budget = options.limits?.cost ?? 1_000_000;
  if (!Number.isSafeInteger(budget) || budget < 0 || budget > 1_000_000)
    invalid("limits", "budget");
  const remaining = budget - sort.length - (search.trim() ? 5 : 0) - (scope ? 1 : 0);
  if (remaining < 0) invalid("query", "budget");
  const where = validateGroup(raw.where, {
    fields: options.fields,
    limits: { ...options.limits, cost: remaining },
  });
  return { version: 1, search, scope, sort, where };
}

/** Supply a synchronous decoder that returns the layout or throws on invalid input. */
export function validateDefinition<P = never>(
  raw: unknown,
  options: QueryOptions & { parsePresentation?: (raw: unknown) => P },
): Definition<P> {
  const hasPresentation = raw != null && Object.hasOwn(raw, "presentation");
  const keys = ["version", "includeSearch", "query"];
  if (hasPresentation) keys.push("presentation");
  record(raw, keys);
  if (raw.version !== 1 || typeof raw.includeSearch !== "boolean") invalid("definition", "invalid");
  const query = validateQuery(raw.query, options);
  if (!raw.includeSearch && query.search) invalid("definition", "search");
  const result: Definition<P> = { version: 1, includeSearch: raw.includeSearch, query };
  if (hasPresentation) {
    if (!options.parsePresentation) invalid("presentation", "unavailable");
    result.presentation = decode("presentation", () =>
      options.parsePresentation!(raw.presentation),
    );
  }
  return result;
}
