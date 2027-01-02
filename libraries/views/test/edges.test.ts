import { expect, test } from "vite-plus/test";
import { sql } from "drizzle-orm";
import {
  compileCondition,
  compileRelationship,
  nextCalendarChange,
  numericAggregate,
  validateQuery,
  ViewsError,
  type Group,
  type Operator,
} from "@makerkit/views";
import { cursorPage } from "@makerkit/views/drizzle";

const where: Group = { match: "all", rules: [] };
const term = (operator: Operator, ...values: string[]) => ({ field: "value", operator, values });

test("decimal sums and means agree with the decimal thresholds used in SQL", () => {
  const accepts = (match: "sum" | "avg", value: string) =>
    compileRelationship<number, "amount">(
      { where, match, field: "amount", operator: "eq", values: [value] },
      { fields: {}, measures: { amount: (n) => n } },
    );
  expect(accepts("sum", "0.3")([0.1, 0.2])).toBe(true);
  expect(accepts("avg", "0.15")([0.1, 0.2])).toBe(true);
  expect(accepts("sum", "0.0000003")([1e-7, 2e-7])).toBe(true);
  expect(accepts("sum", "0.1")([1e15, 0.1, -1e15])).toBe(true);
});

test("numericAggregate treats empty observations and zero counts separately", () => {
  const count = numericAggregate("count", "eq", ["0"]);
  const avg = numericAggregate("avg", "between", ["0", "1"]);
  expect(count.matches()).toBe(true);
  expect(avg.matches()).toBe(false);
  avg.add(null);
  avg.add(0);
  avg.add(1);
  expect(avg.matches()).toBe(true);
  expect(() => avg.add(NaN)).toThrow(ViewsError);
});

test("sparse collections never satisfy a flag, none, or an every association", () => {
  const tags = { type: "tags" } as const;
  const sparse: string[] = [];
  sparse.length = 2;
  expect(() => compileCondition(term("none", "blocked"), tags)(sparse)).toThrow(ViewsError);
  expect(() => compileCondition(term("notEmpty"), tags)(sparse)).toThrow(ViewsError);
  expect(() => compileRelationship({ where, match: "every" }, { fields: {} })(sparse)).toThrow(
    ViewsError,
  );
});

test("JSONB preview matches ordinary whitespace and accepts exact serialized text for lossless checks", () => {
  const field = { type: "json" } as const;
  expect(
    compileCondition(term("containsText", '"a": 1, "level": "pro"'), field)({ level: "pro", a: 1 }),
  ).toBe(true);
  expect(
    compileCondition(term("containsText", '"n": 1.00'), field, { jsonInput: "text" })(
      '{"n": 1.00}',
    ),
  ).toBe(true);
  expect(compileCondition(term("notNull"), field, { jsonInput: "text" })("null")).toBe(true);
  expect(compileCondition(term("notNull"), field, { jsonInput: "text" })(null)).toBe(false);
  expect(compileCondition(term("hasKey", "x"), field, { jsonInput: "text" })('{"x": true}')).toBe(
    true,
  );
  expect(() => compileCondition(term("notNull"), field)(new Date())).toThrow(ViewsError);
});

test("search, sorting and scope share one query budget with conditions", () => {
  const input = {
    version: 1,
    where,
    search: "needle",
    scope: "mine",
    sort: [{ id: "id", desc: false }],
  };
  const options = { fields: {}, allowSearch: true, scopes: ["mine"], sortKeys: ["id"] };
  expect(() => validateQuery(input, { ...options, limits: { cost: 6 } })).toThrow(ViewsError);
  expect(validateQuery(input, { ...options, limits: { cost: 7 } })).toEqual(input);
});

test("a cursor pins its exact sort directions, scope and immutable value reader", () => {
  const unique = {
    column: sql`id`,
    direction: "asc" as const,
    value: (n: number) => n,
    accept: Number.isSafeInteger,
  };
  const opts = { keys: [], scope: "scope", unique };
  const before = cursorPage(opts);
  const token = before.next(1);
  unique.value = () => 3;
  expect(before.next(1)).toBe(token);
  expect(() =>
    cursorPage({ ...opts, unique: { ...unique, direction: "desc" }, after: token }),
  ).toThrow(ViewsError);
  expect(() => cursorPage({ ...opts, scope: " " })).toThrow(ViewsError);
  expect(() => before.next(Number.MAX_SAFE_INTEGER + 1)).toThrow(ViewsError);
});

test("calendar changes include skipped dates and a clock that returns to yesterday", () => {
  const next = (at: string, zone: string) => nextCalendarChange(new Date(at), zone).toISOString();
  expect(next("2026-11-01T05:30Z", "America/New_York")).toBe("2026-11-02T05:00:00.000Z");
  expect(next("2026-03-08T07:00Z", "America/New_York")).toBe("2026-03-09T04:00:00.000Z");
  expect(next("2006-10-29T02:30:30Z", "America/St_Johns")).toBe("2006-10-29T02:31:00.000Z");
  expect(next("2006-10-29T02:31:00Z", "America/St_Johns")).toBe("2006-10-29T03:30:00.000Z");
  expect(next("2011-12-30T09:00Z", "Pacific/Apia")).toBe("2011-12-30T10:00:00.000Z");
  expect(() => nextCalendarChange(new Date(NaN), "UTC")).toThrow(ViewsError);
});
