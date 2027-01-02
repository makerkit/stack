import type { Operator } from "./validate.ts";

export { ViewsError, isViewsError, type ViewsErrorCode } from "./errors.ts";
export { validateGroup, validateQuery, validateDefinition, type Operator } from "./validate.ts";

/** A condition in the version 1 wire format. Preserve opaque IDs as strings. */
export interface Condition {
  field: string;
  operator: Operator;
  values: string[];
}

export interface Group {
  match: "all" | "any";
  rules: (Condition | Group)[];
}

export interface Query {
  version: 1;
  search: string;
  scope: string;
  where: Group;
  sort: { id: string; desc: boolean }[];
}

export interface Definition<P = never> {
  version: 1;
  query: Query;
  includeSearch: boolean;
  presentation?: P;
}

export type FieldType =
  | "text"
  | "number"
  | "currency"
  | "percentage"
  | "boolean"
  | "enum"
  | "select"
  | "status"
  | "user"
  | "relation"
  | "date"
  | "dateTime"
  | "multi"
  | "tags"
  | "json";

/** A server-authorized field. Operators can only narrow the built-in set. */
export interface Field {
  type: FieldType;
  periods?: Readonly<Record<string, import("./dates.ts").CalendarPeriod>>;
  operators?: readonly Operator[] | undefined;
  values?: readonly string[] | undefined;
  disabled?: boolean | undefined;
  validateValue?: ((value: string) => boolean) | undefined;
}

export interface Limits {
  /** Zero permits only a root group. Default 3, maximum 6. */
  depth?: number;
  /** Total number of conditions. Default 30, maximum 100. */
  conditions?: number;
  /** Optional cost ceiling. Text scans and JSON are more expensive than scalar comparisons. */
  cost?: number;
}

export interface FilterOptions {
  fields: Readonly<Record<string, Field>>;
  limits?: Limits | undefined;
}

export interface QueryOptions extends FilterOptions {
  allowSearch?: boolean;
  scopes?: readonly string[];
  sortKeys?: readonly string[];
}
export {
  compileCondition,
  compilePredicate,
  type ReaderField,
  type PredicateOptions,
  type ValueOptions,
} from "./predicate.ts";

export { numericAggregate, type NumericAggregate } from "./numeric.ts";
export {
  calendarPeriod,
  nextCalendarChange,
  type PeriodSpec,
  type CalendarPeriod,
} from "./dates.ts";
export type Measure = "sum" | "avg" | "min" | "max";
type Comparison = Pick<Condition, "values"> & {
  operator: "gt" | "gte" | "lt" | "lte" | "eq" | "neq" | "between";
};
export type Relationship<Key extends string = string> = { where: Group } & (
  | { match: "some" | "none" | "every" }
  | ({ match: "count" } & Comparison)
  | ({ match: Measure; field: Key } & Comparison)
);

export { compileRelationship } from "./relationships.ts";
export { savedViews, type SavedView, type ViewStore } from "./store.ts";
