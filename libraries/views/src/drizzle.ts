import { decodeCursor, encodeCursor, validateId } from "@makerkit/stack-kit";
import { comparison, relationshipLimits } from "./relationships.ts";
import {
  type AnyColumn,
  Column,
  SQL,
  and,
  asc,
  between,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  is,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  not,
  notIlike,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { dayBoundary, relativeDays, shiftDay, utcInstant } from "./dates.ts";
import { invalid } from "./errors.ts";
import type { Condition, Field, FilterOptions, Group, Relationship } from "./index.ts";
import { validateGroup, validateQuery, isNumeric } from "./validate.ts";

export interface DrizzleField extends Field {
  column: AnyColumn | SQL | ((now: Date) => SQL);
  zone?: string | undefined;
  /** Decimal places to shift when the column stores minor units. */
  minorDigits?: number | undefined;
  /** By default text fields and text-backed choices also match the empty string. */
  blank?: "null" | undefined;
  /** Override one validated condition. Return undefined for the normal comparison. */
  predicate?: ((condition: Condition, target: SQL, now: Date) => SQL | undefined) | undefined;
}

export interface DrizzleOptions extends FilterOptions {
  fields: Readonly<Record<string, DrizzleField>>;
  now: Date;
  zone?: string;
  /** First weekday for thisWeek and lastWeek, from Sunday (0) to Saturday (6). Default Monday (1). */
  weekStart?: number | undefined;
}

export interface ViewOptions extends DrizzleOptions {
  search?: (term: string) => SQL;
  scopes?: Readonly<Record<string, SQL>>;
  sort?: Readonly<Record<string, SQL | AnyColumn>>;
  /** The caller supplies the final unique order, including direction. */
  tieBreak: SQL | readonly SQL[];
}

function pattern(value: string, op: string) {
  const literal = value.replace(/[\\%_]/gu, "\\$&");
  if (op === "startsWith") return literal + "%";
  if (op === "endsWith") return "%" + literal;
  if (op === "eq" || op === "neq") return literal;
  return "%" + literal + "%";
}

function amount(value: string, scale = 0): SQL {
  if (!Number.isInteger(scale) || scale < 0 || scale > 18) invalid("minorDigits", "range");
  // Move the decimal point exactly. A numeric parameter forces PostgreSQL to
  // cast indexed integer columns, even for whole amounts like 12.00.
  const [whole, fraction = ""] = value.split(".");
  const integral = whole + fraction.slice(0, scale).padEnd(scale, "0");
  const remainder = fraction.slice(scale);
  if (/[1-9]/u.test(remainder)) return sql`${integral + "." + remainder}::numeric`;
  const integer = BigInt(integral);
  return BigInt.asIntN(64, integer) === integer
    ? sql`${integer.toString()}::bigint`
    : sql`${integer.toString()}::numeric`;
}

function instant(ms: number) {
  return sql`${utcInstant(ms)}::timestamptz`;
}

function onOrAfter(target: SQL, day: string, zone: string) {
  const bounds = dayBoundary(day, zone);
  const lower = gte(target, instant(bounds[0]));
  if (bounds.length === 1) return lower;
  return or(and(lower, lt(target, instant(bounds[1]))), gte(target, instant(bounds[2])))!;
}

function temporal(
  target: SQL,
  field: DrizzleField,
  { operator: op, values }: Condition,
  options: DrizzleOptions,
) {
  const first = values[0]!;
  // A JavaScript Date truncates sub-millisecond precision. Compare the whole
  // visible millisecond while keeping the timestamp column indexable.
  switch (op) {
    case "atInstant":
    case "betweenInstants":
      return and(
        gte(target, instant(Date.parse(first))),
        lt(target, instant(Date.parse(values[1] ?? first) + 1)),
      )!;
    case "beforeInstant":
      return lt(target, instant(Date.parse(first)));
    case "afterInstant":
      return gte(target, instant(Date.parse(first) + 1));
  }
  const zone = field.zone ?? options.zone ?? "UTC";
  const [start, end] =
    op === "during"
      ? relativeDays(first, options.now, zone, options.weekStart, field.periods)
      : [first, values[1] ?? first];
  if (field.type === "date") {
    if (op === "before") return lt(target, start);
    if (op === "after") return gt(target, end);
    return between(target, start, end);
  }
  if (op === "before") return not(onOrAfter(target, start, zone));
  const beyond = onOrAfter(target, shiftDay(end, 1), zone);
  if (op === "after") return beyond;
  return and(onOrAfter(target, start, zone), not(beyond))!;
}

function clause(condition: Condition, options: DrizzleOptions): SQL {
  const field = options.fields[condition.field]!;
  const source = typeof field.column === "function" ? field.column(options.now) : field.column;
  if (!source) invalid("column", "unavailable");
  const target = sql`(${source})`;
  const custom = field.predicate?.(condition, target, options.now);
  if (custom !== undefined) {
    if (!is(custom, SQL)) invalid("predicate", "invalid");
    return sql`(${custom})`;
  }
  const { operator: op, values } = condition;
  const first = values[0]!;
  if ((field.type === "multi" || field.type === "tags") && op !== "isNull" && op !== "notNull") {
    invalid("predicate", "required");
  }
  // UUID and native enum columns reject an empty string as a bound value.
  const emptyString =
    field.blank !== "null" &&
    (field.type === "text" ||
      (["select", "status", "enum", "user", "relation"].includes(field.type) &&
        !is(source, SQL) &&
        ["PgText", "PgVarchar", "PgChar"].includes(source.columnType)));
  switch (op) {
    case "isNull":
      return isNull(target);
    case "notNull":
      return isNotNull(target);
    case "empty":
      return emptyString ? or(isNull(target), eq(target, ""))! : isNull(target);
    case "notEmpty":
      return emptyString ? and(isNotNull(target), ne(target, ""))! : isNotNull(target);
    case "in":
      return inArray(target, values);
    case "notIn":
      return notInArray(target, values);
    case "hasKey":
      return sql`jsonb_exists(${target}::jsonb,${first})`;
    case "containsText":
      return ilike(sql`${target}::text`, pattern(first, op));
  }
  if (field.type === "date" || field.type === "dateTime")
    return temporal(target, field, condition, options);
  if (field.type === "boolean") return eq(target, op === "true" || first === "true");
  if (field.type === "text") {
    const compare = op === "neq" || op === "notContains" ? notIlike : ilike;
    return compare(target, pattern(first, op));
  }
  const bound = isNumeric(field.type) ? amount(first, field.minorDigits) : first;
  switch (op) {
    case "eq":
      return eq(target, bound);
    case "neq":
      return ne(target, bound);
    case "gt":
      return gt(target, bound);
    case "gte":
      return gte(target, bound);
    case "lt":
      return lt(target, bound);
    case "lte":
      return lte(target, bound);
    case "between":
      return between(target, bound, amount(values[1]!, field.minorDigits));
    default:
      return invalid("operator", "unavailable");
  }
}

function compile(group: Group, options: DrizzleOptions): SQL | undefined {
  if (!(options.now instanceof Date) || !Number.isFinite(options.now.getTime()))
    invalid("now", "invalid");
  const { weekStart = 1 } = options;
  if (!Number.isInteger(weekStart) || weekStart < 0 || weekStart > 6) invalid("weekStart", "range");
  const parts = group.rules.map((rule) =>
    "rules" in rule ? compile(rule, options) : clause(rule, options),
  );
  return group.match === "all" ? and(...parts) : or(...parts);
}

/** Compile only the authorized filters. Combine with the caller's row visibility predicate. */
export function compileWhere(group: unknown, options: DrizzleOptions): SQL | undefined {
  return compile(validateGroup(group, options), options);
}

/** Reuse where for aggregates and orderBy for deterministic pages. */
export function compileView(
  raw: unknown,
  options: ViewOptions,
): { where: SQL | undefined; orderBy: SQL[] } {
  const { search, scope, where, sort } = validateQuery(raw, {
    fields: options.fields,
    limits: options.limits,
    allowSearch: typeof options.search === "function",
    scopes: Object.keys(options.scopes ?? {}),
    sortKeys: Object.keys(options.sort ?? {}),
  });
  const term = search.trim();
  const filter = compile(where, options);
  const extra = scope ? options.scopes![scope] : undefined;
  const found = term ? options.search!(term) : undefined;
  if (scope && !is(extra, SQL)) invalid("scope", "unavailable");
  if (term && !is(found, SQL)) invalid("search", "unavailable");
  const tail = is(options.tieBreak, SQL) ? [options.tieBreak] : options.tieBreak;
  if (!Array.isArray(tail) || !tail.length || Array.from(tail).some((value) => !is(value, SQL)))
    invalid("tieBreak", "invalid");
  const order = sort.map((item) => {
    const column = options.sort![item.id];
    if (!column) invalid("sort", "unavailable");
    return item.desc ? desc(column) : asc(column);
  });
  // A caller-supplied OR expression is a single conjunct, including when no filters are active.
  const visible = and(extra && sql`(${extra})`, filter, found && sql`(${found})`);
  return { where: visible, orderBy: [...order, ...tail] };
}
/** Correlated subqueries, with a mandatory host-owned join and child access predicate. */
export function relatedWhere<K extends string>(
  rule: Relationship<K>,
  options: DrizzleOptions & {
    from: SQL;
    scope: SQL;
    measures?: Readonly<Record<K, SQL | AnyColumn>>;
  },
): SQL {
  const cmp = comparison(rule);
  const { from, scope, measures } = options;
  if (!is(from, SQL) || !is(scope, SQL)) invalid("relationship", "scope");
  const predicate =
    compileWhere(rule.where, {
      ...options,
      limits: { ...options.limits, cost: relationshipLimits(options.limits?.cost, rule.match) },
    }) ?? sql`true`;
  const filtered = sql`from ${from} where (${scope}) and (${predicate})`;
  if (rule.match === "every")
    return sql`not exists(select 1 from ${from} where (${scope}) and (${predicate}) is not true)`;
  if (rule.match === "some") return sql`exists(select 1 ${filtered})`;
  if (rule.match === "none") return sql`not exists(select 1 ${filtered})`;
  let result = sql`count(*)`;
  if ("field" in rule) {
    const column =
      measures && Object.hasOwn(measures, rule.field) ? measures[rule.field] : undefined;
    if (!column) invalid("relationship", "measure");
    const aggregates = {
      min: sql`min(${column})`,
      max: sql`max(${column})`,
      avg: sql`avg(${column})`,
      sum: sql`sum(${column})`,
    };
    result = aggregates[rule.match];
  }
  return clause(cmp!, {
    now: options.now,
    fields: { result: { type: "number", column: sql`select ${result} ${filtered}` } },
  });
}

/** Opt-in PostgreSQL text[] storage for tags and multi-selects. */
export function textArrayPredicate({ operator, values }: Condition, target: SQL): SQL | undefined {
  const needles = sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`,`,
  )}]::text[]`;
  switch (operator) {
    case "empty":
      return sql`coalesce(cardinality(${target}),0)=0`;
    case "notEmpty":
      return sql`cardinality(${target})>0`;
    case "all":
      return sql`${target} @> ${needles}`;
    case "any":
      return sql`${target} && ${needles}`;
    case "none":
      return sql`not (${target} && ${needles})`;
    default:
      return undefined;
  }
}

type Position = string | number | boolean | null;
export interface CursorColumn<Row> {
  column: AnyColumn | SQL;
  direction: "asc" | "desc";
  /** Return the exact ordered value (including all timestamp precision). */
  value: (row: Row) => Position;
  accept: (value: Position) => boolean;
}
/** Append a unique, non-null final key. All keys sort nulls last in either direction. */
export function cursorPage<Row>({
  keys,
  unique,
  scope,
  after,
}: {
  keys: readonly CursorColumn<Row>[];
  unique: CursorColumn<Row>;
  scope: string;
  after?: string;
}) {
  if (validateId(scope) || !scope.trim() || !Array.isArray(keys) || keys.length > 10)
    invalid("cursor", "order");
  const order = [...keys, unique].map((key: CursorColumn<Row>) => {
    if (
      !key ||
      (key.direction !== "asc" && key.direction !== "desc") ||
      (!is(key.column, Column) && !is(key.column, SQL)) ||
      typeof key.value !== "function" ||
      typeof key.accept !== "function"
    )
      invalid("cursor", "order");
    return { ...key };
  });
  const directions = order.map((key) => (key.direction === "asc" ? "a" : "d")).join("");
  function read<T>(fn: () => T): T {
    try {
      const value = fn();
      if (
        value &&
        typeof value === "object" &&
        "then" in value &&
        typeof value.then === "function"
      ) {
        void Promise.resolve(value).catch(() => undefined);
        return invalid("cursor", "async");
      }
      return value;
    } catch {
      return invalid("cursor", "key");
    }
  }
  function validate(values: unknown): Position[] {
    if (!Array.isArray(values) || values.length !== order.length || values.at(-1) === null)
      invalid("cursor", "position");
    return order.map((key, i) => {
      const value: unknown = values[i];
      if (
        value !== null &&
        typeof value !== "boolean" &&
        !(
          typeof value === "string" &&
          value.length <= 512 &&
          value.isWellFormed() &&
          !value.includes("\0")
        ) &&
        !(
          typeof value === "number" &&
          Number.isFinite(value) &&
          Math.abs(value) <= Number.MAX_SAFE_INTEGER
        )
      )
        return invalid("cursor", "value");
      if (read(() => key.accept(value)) !== true) return invalid("cursor", "key");
      return value;
    });
  }
  function next(row: Row) {
    const values = validate(order.map((key) => read(() => key.value(row))));
    const token = encodeCursor({ scope, directions, values });
    if (!decodeCursor(token)) invalid("cursor", "size");
    return token;
  }
  const orderBy = order.map(
    ({ column, direction }) => sql`${direction === "asc" ? asc(column) : desc(column)} nulls last`,
  );
  if (after === undefined) return { next, orderBy, where: undefined };
  const data = decodeCursor(after);
  if (!data || data.scope !== scope || data.directions !== directions) invalid("cursor", "scope");
  const values = validate(data.values);
  const terms: SQL[] = [];
  const prefix: SQL[] = [];
  for (const [i, { column, direction }] of order.entries()) {
    const v = values[i]!;
    if (v !== null) {
      const compare = direction === "asc" ? gt : lt;
      const beyond = compare(sql`${column}`, sql`${v}`);
      terms.push(and(...prefix, i === order.length - 1 ? beyond : or(beyond, isNull(column)))!);
    }
    prefix.push(v === null ? isNull(column) : eq(sql`${column}`, sql`${v}`));
  }
  return { next, orderBy, where: or(...terms)! };
}
