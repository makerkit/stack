import { compareJson } from "./json.ts";
import { decimal, numeric } from "./numeric.ts";
import { relativeDays, utcInstant, validDay, validInstant } from "./dates.ts";
import { invalid } from "./errors.ts";
import type { Field, Condition, Group, Limits } from "./index.ts";
import { isNumeric, validateGroup } from "./validate.ts";

export interface ValueOptions {
  now?: Date | undefined;
  zone?: string | undefined;
  weekStart?: number | undefined;
  minorDigits?: number | undefined;
  blank?: "null" | undefined;
  /** Bind JSON fields to their original PostgreSQL column::text instead of parsed values. */
  jsonInput?: "text" | undefined;
}
export interface ReaderField<Row> extends Field, ValueOptions {
  read: (row: Row) => unknown;
}
export interface PredicateOptions<Row> extends ValueOptions {
  fields: Readonly<Record<string, ReaderField<Row>>>;
  limits?: Limits;
}
const bad = (): never => invalid("reader", "value");

function temporal(
  { operator: op, values }: Condition,
  field: Field,
  { now, zone = "UTC", weekStart = 1 }: ValueOptions,
) {
  const first = values[0]!;
  const last = values[1] ?? first;
  if (!Number.isInteger(weekStart) || weekStart < 0 || weekStart > 6) invalid("weekStart", "range");
  if (op === "during" && !(now instanceof Date)) invalid("now", "required");
  const [start, end] =
    op === "during" ? relativeDays(first, now!, zone, weekStart, field.periods) : [first, last];
  const instant =
    op === "beforeInstant" ||
    op === "afterInstant" ||
    op === "atInstant" ||
    op === "betweenInstants";
  const lower = Date.parse(first),
    upper = Date.parse(last);
  const timestamp = field.type === "dateTime";
  const format = timestamp && !instant ? dateReader(zone) : undefined;
  return (raw: unknown) => {
    let day: string;
    if (timestamp) {
      if (!(raw instanceof Date) && (typeof raw !== "string" || !validInstant(raw))) return bad();
      const ms = raw instanceof Date ? raw.getTime() : Date.parse(raw);
      utcInstant(ms);
      if (op === "beforeInstant") return ms < lower;
      if (op === "afterInstant") return ms > upper;
      if (instant) return ms >= lower && ms <= upper;
      day = format!(ms);
    } else {
      if (!(raw instanceof Date) && typeof raw !== "string") return bad();
      day = raw instanceof Date ? utcInstant(raw.getTime()).slice(0, 10) : raw;
      if (!validDay(day)) return bad();
    }
    if (op === "before") return day < start;
    if (op === "after") return day > end;
    return day >= start && day <= end;
  };
}

function dateReader(zone: string) {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return (ms: number) => {
      const parts = formatter.formatToParts(ms);
      const part = (name: string) => parts.find((p) => p.type === name)!.value;
      return [part("year").padStart(4, "0"), part("month"), part("day")].join("-");
    };
  } catch {
    return invalid("zone", "unknown");
  }
}
function bind(
  { type, ...config }: Field,
  c: Condition,
  options: ValueOptions,
): (value: unknown) => boolean {
  const { operator: op, values } = c;
  const first = values[0]!;
  const collection = type === "multi" || type === "tags";
  const text = type === "text";
  const choices = ["select", "status", "enum", "user", "relation"].includes(type);
  const { jsonInput } = options;
  if (jsonInput !== undefined && jsonInput !== "text") invalid("jsonInput", "unknown");
  const emptyValue = options.blank !== "null" && (text || choices);
  const compare = () => {
    if (["isNull", "notNull", "empty", "notEmpty"].includes(op)) return () => false;
    if (isNumeric(type)) return numeric(c, options.minorDigits);
    if (type === "dateTime" || type === "date") return temporal(c, { type, ...config }, options);
    if (type === "boolean")
      return (v: unknown) =>
        typeof v === "boolean" ? v === (op === "true" || first === "true") : bad();
    if (collection)
      return (v: unknown) => {
        const set = new Set(v as string[]);
        if (op === "all") return values.every((x) => set.has(x));
        const any = values.some((x) => set.has(x));
        return op === "none" ? !any : any;
      };
    const needle = text ? first.toLowerCase() : first;
    return (v: unknown) => {
      if (typeof v !== "string") return bad();
      const str = text ? v.toLowerCase() : v;
      switch (op) {
        case "eq":
          return str === needle;
        case "neq":
          return str !== needle;
        case "contains":
          return str.includes(needle);
        case "notContains":
          return !str.includes(needle);
        case "startsWith":
          return str.startsWith(needle);
        case "endsWith":
          return str.endsWith(needle);
        case "in":
          return values.includes(str);
        case "notIn":
          return !values.includes(str);
        default:
          return bad();
      }
    };
  };
  const predicate = compare();
  return (value) => {
    if (value === undefined) return bad();
    if (
      value !== null &&
      typeof value === "object" &&
      "then" in value &&
      typeof value.then === "function"
    ) {
      void Promise.resolve(value).catch(() => undefined);
      return bad();
    }
    if (value === null) return op === "isNull" || op === "empty";
    if (collection) {
      if (!Array.isArray(value) || value.length > 100_000) return bad();
      for (let i = 0; i < value.length; i++)
        if (!Object.hasOwn(value, i) || typeof value[i] !== "string") return bad();
    }
    if (type === "json") {
      try {
        return compareJson(value, jsonInput, op, first);
      } catch {
        return bad();
      }
    }
    if (op === "isNull" || op === "notNull" || op === "empty" || op === "notEmpty") {
      if ((text || choices) && typeof value !== "string") return bad();
      if (isNumeric(type)) decimal(value);
      if (type === "boolean" && typeof value !== "boolean") return bad();
      if (type === "date" || type === "dateTime") {
        if (value instanceof Date) utcInstant(value.getTime());
        else if (
          typeof value !== "string" ||
          !(type === "date" ? validDay(value) : validInstant(value))
        )
          return bad();
      }
    }
    if (op === "isNull") return false;
    if (op === "notNull") return true;
    if (op === "empty" || op === "notEmpty") {
      const empty =
        (emptyValue && value === "") || (collection && Array.isArray(value) && value.length === 0);
      return op === "empty" ? empty : !empty;
    }
    try {
      return predicate(value);
    } catch {
      return bad();
    }
  };
}

/** Compare one validated wire condition with a host-provided scalar or collection. */
export function compileCondition(
  condition: Condition,
  field: Field,
  options: ValueOptions = {},
): (value: unknown) => boolean {
  const fields = Object.create(null) as Record<string, Field>;
  if (!condition || typeof condition.field !== "string") return invalid("field", "unavailable");
  fields[condition.field] = field;
  const parsed = validateGroup({ match: "all", rules: [condition] }, { fields }).rules[0]!;
  if ("rules" in parsed) return invalid("field", "condition");
  return bind(field, parsed, options);
}

/** Compile a bounded group once. No implicit property traversal or coercion. */
export function compilePredicate<Row>(
  group: unknown,
  options: PredicateOptions<Row>,
): (row: Row) => boolean {
  function visit(g: Group): (row: Row) => boolean {
    const parts = g.rules.map((item) => {
      if ("rules" in item) return visit(item);
      const field = options.fields[item.field]!;
      const read = field.read;
      if (typeof read !== "function") invalid("reader", "missing");
      const test = bind(field, item, { ...options, ...field });
      return (row: Row) => {
        try {
          return test(read(row));
        } catch {
          return bad();
        }
      };
    });
    return g.match === "all"
      ? (row) => parts.every((fn) => fn(row))
      : (row) => parts.some((fn) => fn(row));
  }
  return visit(validateGroup(group, options));
}
