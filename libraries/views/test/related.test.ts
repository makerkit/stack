import { PGlite } from "@electric-sql/pglite";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { pgTable, text, integer, numeric, timestamp, jsonb, date } from "drizzle-orm/pg-core";
import { expect, test, beforeAll, afterAll } from "vite-plus/test";
import {
  calendarPeriod,
  compileCondition,
  compileRelationship,
  savedViews,
  ViewsError,
  type SavedView,
  type Condition,
  type Group,
  type Relationship,
  type Field,
} from "@makerkit/views";
import {
  compileWhere,
  cursorPage,
  relatedWhere,
  textArrayPredicate,
  type DrizzleField,
} from "@makerkit/views/drizzle";

const client = new PGlite(),
  db = drizzle(client);
const deals = pgTable("deals", {
  id: integer().primaryKey(),
  name: text(),
  tenant: text(),
  amount: numeric(),
  tags: text().array(),
  details: jsonb(),
  day: date(),
  created: timestamp({ withTimezone: true }),
});
const notes = pgTable("notes", { deal: integer(), tenant: text(), score: integer() });
const now = new Date("2026-03-09T02:00:00Z");
beforeAll(async () => {
  await client.exec(`create table deals(id integer primary key, name text, tenant text,amount numeric,tags text[],details jsonb,day date,created timestamptz);
 insert into deals values(1,'A_100%','one',9007199254740993.01,'{vip,open}','{"name":"demo"}','2026-03-06','2026-03-08 07:00Z'),(2,'A_100%','one',-0.12,'{}','{}','2026-03-02','2026-03-09 04:00Z'),(3,null,'one',null,null,null,null,null),(4,'A_100%','two',0,null,null,null,null);
 create table notes(deal int,tenant text,score int);
 insert into notes values(1,'one',3),(1,'one',null),(1,'two',30),(2,'one',5);`);
});
afterAll(() => client.close());
const ids = async (where: ReturnType<typeof compileWhere>) =>
  (
    await db
      .select({ id: deals.id })
      .from(deals)
      .where(and(eq(deals.tenant, "one"), where))
      .orderBy(deals.id)
  ).map((r) => r.id);
const rule = (field: string, operator: Condition["operator"], ...values: string[]): Condition => ({
  field,
  operator,
  values,
});
const all = (...rules: Condition[]): Group => ({ match: "all", rules });

test("dates, decimals, text, JSON, arrays and SQL nulls agree across client and database", async () => {
  const fields: Record<string, DrizzleField> = {
    name: { type: "text", column: deals.name },
    amount: { type: "currency", column: deals.amount },
    details: { type: "json", column: deals.details },
    day: {
      type: "date",
      column: deals.day,
      periods: { working: calendarPeriod({ unit: "businessDays", length: 2 }) },
    },
    created: { type: "dateTime", column: deals.created },
    tags: { type: "multi", column: deals.tags, predicate: textArrayPredicate },
  };
  const zone = "America/New_York";
  const rows = await db.select().from(deals).where(eq(deals.tenant, "one")).orderBy(deals.id);
  for (const c of [
    rule("name", "contains", "a_100%"),
    rule("name", "neq", "another"),
    rule("amount", "gt", "9007199254740993"),
    rule("amount", "lt", "0"),
    rule("day", "during", "working"),
    rule("created", "during", "today"),
    rule("created", "afterInstant", "2026-03-08T07:00:00Z"),
    rule("tags", "none", "vip"),
    rule("tags", "empty"),
    rule("tags", "all", "vip", "open"),
    rule("details", "hasKey", "name"),
    rule("details", "containsText", "demo"),
    rule("name", "isNull"),
  ]) {
    const check = compileCondition(c, fields[c.field]!, { now, zone });
    expect(await ids(compileWhere(all(c), { now, zone, fields }))).toEqual(
      rows.filter((r) => check(r[c.field as keyof typeof r])).map((r) => r.id),
    );
  }
  expect(() =>
    compileWhere(all(rule("name", "contains", "a")), { now, fields, limits: { cost: 2 } }),
  ).toThrow(ViewsError);
  expect(() => compileCondition(rule("day", "during", "working"), fields.day!)).toThrow(ViewsError);
  expect(() =>
    compileCondition(rule("name", "notNull"), fields.name!)(Promise.resolve("name")),
  ).toThrow(ViewsError);
});

test("every treats null as a miss, vacuous truth holds and aggregates cannot see another tenant", async () => {
  const scope = and(eq(notes.tenant, deals.tenant), eq(notes.deal, deals.id))!;
  const where = all(rule("score", "gte", "3"));
  const rules: Relationship<"score">[] = [
    { match: "some", where },
    { match: "every", where },
    { match: "none", where },
    { match: "count", where, operator: "eq", values: ["1"] },
    { match: "sum", field: "score", operator: "gte", values: ["4"], where },
  ];
  for (const item of rules) {
    const testRelated = compileRelationship<number | null, "score">(item, {
      fields: { score: { type: "number", read: (n) => n } },
      measures: { score: (n) => n },
    });
    const actual = await ids(
      relatedWhere(item, {
        from: sql`${notes}`,
        scope,
        now,
        fields: { score: { type: "number", column: notes.score } },
        measures: { score: notes.score },
      }),
    );
    expect(actual).toEqual(
      [[3, null], [5], []].flatMap((values, i) => (testRelated(values) ? [i + 1] : [])),
    );
  }
});

test("cursor pages tied values then nulls, and rejects a different query revision", async () => {
  type Row = { name: string | null; id: number };
  const options = {
    scope: "one:v2",
    keys: [
      {
        column: deals.name,
        direction: "desc" as const,
        value: (row: Row) => row.name,
        accept: (v: unknown) => v === null || typeof v === "string",
      },
    ],
    unique: {
      column: deals.id,
      direction: "asc" as const,
      value: (row: Row) => row.id,
      accept: Number.isSafeInteger,
    },
  };
  let after: string | undefined;
  const seen: number[] = [];
  for (let i = 0; i < 4; i++) {
    const page = cursorPage({ ...options, ...(after ? { after } : {}) });
    const [row] = await db
      .select()
      .from(deals)
      .where(and(eq(deals.tenant, "one"), page.where))
      .orderBy(...page.orderBy)
      .limit(1);
    if (!row) break;
    seen.push(row.id);
    after = page.next(row);
  }
  expect(seen).toEqual([1, 2, 3]);
  expect(() => cursorPage({ ...options, scope: "two", after: after! })).toThrow(ViewsError);
});
test("sharing revalidates the current field policy and refuses stale writes", async () => {
  let current: SavedView | null = null;
  const store = {
    load: async () => current,
    compareAndSet: async (_: number | null, row: SavedView) => {
      current = row;
      return true;
    },
  };
  const access = (actorId: string, fields: Record<string, Field> = { name: { type: "text" } }) =>
    savedViews(store, {
      tenantId: "a",
      actorId,
      options: { fields },
      mayShare: async (id) => id === "viewer",
    });
  const definition = {
    version: 1,
    includeSearch: false,
    query: { version: 1, where: all(rule("name", "eq", "A")), search: "", scope: "", sort: [] },
  };
  const draft = { id: "view", expectedRevision: null, definition, readers: ["viewer"] };
  await access("owner").save(draft);
  expect((await access("viewer").open("view"))?.revision).toBe(1);
  expect(await access("stranger").open("view")).toBeNull();
  await expect(access("viewer", {}).open("view")).rejects.toThrow(ViewsError);
  await expect(access("owner").save(draft)).rejects.toThrow(ViewsError);
  await expect(access("viewer").save({ ...draft, expectedRevision: 1 })).rejects.toThrow(
    ViewsError,
  );
});
