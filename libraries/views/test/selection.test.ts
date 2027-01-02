import { PGlite } from "@electric-sql/pglite";
import { and, asc, count, desc, eq, sql, sum } from "drizzle-orm";
import {
  bigint,
  date,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { compileView, compileWhere, type DrizzleField } from "@makerkit/views/drizzle";
import { ViewsError } from "@makerkit/views";

const client = new PGlite();
const db = drizzle(client);
const items = pgTable("item", {
  key: integer("key").notNull(),
  org: text("org").notNull(),
  label: text("label"),
  fee: bigint("fee", { mode: "bigint" }),
  owner: text("owner"),
  booked: date("booked"),
  start: timestamp("start", { withTimezone: true }),
  data: jsonb("data"),
  tags: text("tags").array(),
  status: varchar("status"),
  kind: pgEnum("kind", ["open", "closed"])("kind"),
  userId: uuid("user_id"),
});
const warehouses = pgTable("warehouse", { key: integer("key"), area: text("area") });
const now = new Date("2027-02-01T08:00:00Z");
const options = {
  now,
  fields: {
    name: { type: "text", column: items.label },
    price: { type: "currency", minorDigits: 2, column: items.fee },
    owner: { type: "relation", column: items.owner },
    day: { type: "date", column: items.booked },
    instant: { type: "dateTime", column: items.start, zone: "America/New_York" },
    payload: { type: "json", column: items.data },
    "slot.open?": {
      type: "boolean",
      column: (clock: Date) => sql`${items.start} > ${clock.toISOString()}::timestamptz`,
    },
  } satisfies Record<string, DrizzleField>,
};

function rule(field: string, operator: string, ...values: string[]) {
  return { field, operator, values };
}
const all = (...rules: unknown[]) => ({ match: "all", rules });
const query = { version: 1, search: "", scope: "", sort: [], where: all() };

beforeAll(async () => {
  await client.exec(`
    create table item (key int, org text, label text, fee bigint, owner text, booked date, start timestamptz, data jsonb, tags text[]);
    create type kind as enum ('open', 'closed');
    alter table item add status varchar, add kind kind, add user_id uuid;
    insert into item (key,org,label,fee,owner,booked,start,data,tags) values
    (1,'a','Fix 20%_OFF',4000010,' A','2027-02-07','2027-03-14 05:00Z','{"status":"new"}','{hot,cold}'),
    (2,'a','',4000009,'A','2027-02-01','2027-03-15 03:59:59.999Z','["status"]','{hot}'),
    (3,'a',null,5000000,'a','2027-02-08','2027-03-15 04:00Z',null,null),
    (4,'b','Fix 20XYOFF',4000010,' A','2027-02-06',null,null,'{}');
    update item set status = label;
    update item set kind = 'open', user_id = gen_random_uuid() where key = 1;
    create table warehouse (key int, area text);
    insert into warehouse values (1, 'local'),(3,'abroad');
  `);
});
afterAll(async () => {
  await client.close();
});

async function ids(group: unknown, fields: Record<string, DrizzleField> = options.fields) {
  const condition = compileWhere(group, { fields, now });
  const result = await db
    .select({ key: items.key })
    .from(items)
    .where(condition)
    .orderBy(asc(items.key));
  return result.map((row) => row.key);
}

test("one selection drives scoped groups, bounded pages and ordered IDs", async () => {
  const selected = compileView(
    {
      ...query,
      scope: "mine",
      search: "Fix",
      sort: [{ id: "cost", desc: true }],
      where: all(rule("price", "gte", "40000.10"), {
        match: "any",
        rules: [rule("day", "during", "next7Days"), rule("owner", "eq", "A")],
      }),
    },
    {
      ...options,
      scopes: { mine: eq(items.owner, " A") },
      search: (term) => sql`left(${items.label},3)=${term}`,
      sort: { cost: items.fee },
      tieBreak: [asc(items.org), desc(items.key)],
    },
  );
  const visible = and(eq(items.org, "a"), selected.where);
  const totals = await db
    .select({ total: count(), amount: sum(items.fee) })
    .from(items)
    .where(visible)
    .groupBy(items.owner);
  const page = await db
    .select({ key: items.key })
    .from(items)
    .where(visible)
    .orderBy(...selected.orderBy)
    .limit(1);
  expect(totals).toEqual([{ total: 1, amount: "4000010" }]);
  expect(page).toEqual([{ key: 1 }]);
  const raw = await db
    .select({ key: items.key })
    .from(items)
    .where(selected.where)
    .orderBy(...selected.orderBy);
  expect(raw).toEqual([{ key: 1 }, { key: 4 }]);
});

test("text matching treats patterns literally and excludes nulls from negative filters", async () => {
  expect(await ids(all(rule("name", "contains", "20%_off")))).toEqual([1]);
  expect(await ids(all(rule("name", "notContains", "Fix")))).toEqual([2]);
  expect(await ids(all(rule("name", "empty")))).toEqual([2, 3]);
  expect(
    await ids(all(rule("name", "empty")), { name: { ...options.fields.name, blank: "null" } }),
  ).toEqual([3]);
  expect(await ids(all(rule("owner", "in", " A", "a")))).toEqual([1, 3, 4]);
});

test("empty string choice keys match the UI without comparing UUIDs or enums to empty text", async () => {
  const fields = {
    status: { type: "status", column: items.status },
    id: { type: "relation", column: items.label },
    kind: { type: "enum", column: items.kind },
    user: { type: "user", column: items.userId },
  } satisfies Record<string, DrizzleField>;
  expect(await ids(all(rule("status", "empty")), fields)).toEqual([2, 3]);
  expect(await ids(all(rule("id", "notEmpty")), fields)).toEqual([1, 4]);
  expect(await ids(all(rule("kind", "notEmpty")), fields)).toEqual([1]);
  expect(await ids(all(rule("user", "empty")), fields)).toEqual([2, 3, 4]);
  expect(
    await ids(all(rule("status", "empty")), { status: { ...fields.status, blank: "null" } }),
  ).toEqual([3]);
});

test("calendar days cross a 23-hour DST transition and instant comparisons honor offsets", async () => {
  expect(await ids(all(rule("instant", "on", "2027-03-14")))).toEqual([1, 2]);
  expect(await ids(all(rule("instant", "atInstant", "2027-03-15T00:00:00-04:00")))).toEqual([3]);
  expect(await ids(all(rule("instant", "atInstant", "2027-03-15T20:00:00+16:00")))).toEqual([3]);
  expect(
    await ids(
      all(rule("instant", "betweenInstants", "2027-03-14T05:00Z", "2027-03-15T03:59:59.999Z")),
    ),
  ).toEqual([1, 2]);
  expect(await ids(all(rule("day", "during", "next7Days")))).toEqual([1, 2, 4]);
  expect(await ids(all(rule("slot.open?", "eq", "true")))).toEqual([1, 2, 3]);
});

test("a Sunday-start week and the prior week meet across the year boundary", async () => {
  const week = async (period: string, weekStart?: number) => {
    const where = compileWhere(all(rule("day", "during", period)), {
      now: new Date("2027-01-01T12:00Z"),
      weekStart,
      fields: {
        day: {
          type: "date",
          column: sql`(array['2026-12-26','2026-12-27','2027-01-02','2027-01-03']::date[])[${items.key}]`,
        },
      },
    });
    const result = await db
      .select({ id: items.key })
      .from(items)
      .where(where)
      .orderBy(asc(items.key));
    return result.map((row) => row.id);
  };
  expect(await week("thisWeek", 0)).toEqual([2, 3]);
  expect(await week("lastWeek", 0)).toEqual([1]);
  expect(await week("thisWeek")).toEqual([3, 4]);
  for (const start of [-1, 7, 0.5, NaN])
    await expect(week("thisWeek", start)).rejects.toThrow(ViewsError);
});

test("PostgreSQL JSON membership and serialized text use native JSONB semantics", async () => {
  expect(await ids(all(rule("payload", "hasKey", "status")))).toEqual([1, 2]);
  expect(await ids(all(rule("payload", "containsText", '"status":"new"')))).toEqual([]);
  expect(await ids(all(rule("payload", "containsText", '"status": "new"')))).toEqual([1]);
});

test("exact numerics survive units conversion and integer bounds beyond JS precision", async () => {
  const fields = {
    reference: { type: "number", column: sql`9007199254740992::bigint + ${items.key}` },
    charge: { type: "currency", column: items.fee, minorDigits: 6 },
    ratio: { type: "number", column: sql`123456789012345::numeric + ${items.key} * 0.0000000001` },
  } satisfies Record<string, DrizzleField>;
  expect(await ids(all(rule("reference", "eq", "9007199254740993")), fields)).toEqual([1]);
  expect(await ids(all(rule("charge", "gte", "4.0000091")), fields)).toEqual([1, 3, 4]);
  expect(
    await ids(
      all(rule("ratio", "between", "123456789012345.0000000002", "123456789012345.0000000003")),
      fields,
    ),
  ).toEqual([2, 3]);
});

test("legacy duplicate choices and boolean equality give the same rows as their UI equivalents", async () => {
  const fields = {
    ...options.fields,
    tier: { type: "enum", column: items.org, values: ["a", "b"] },
  } satisfies Record<string, DrizzleField>;
  const legacy = all(rule("tier", "in", "a", "b", "a"), rule("slot.open?", "eq", "true"));
  const canonical = all(rule("tier", "in", "a", "b"), rule("slot.open?", "true"));
  expect(await ids(legacy, fields)).toEqual([1, 2, 3]);
  expect(await ids(canonical, fields)).toEqual([1, 2, 3]);
});

test("joins are supplied by the caller and missing joined rows stay addressable", async () => {
  const where = compileWhere(all(rule("location", "isNull")), {
    fields: { location: { type: "text", column: warehouses.area } },
    now,
  });
  const results = await db
    .select({ key: items.key })
    .from(items)
    .leftJoin(warehouses, eq(warehouses.key, items.key))
    .where(and(eq(items.org, "a"), where));
  expect(results).toEqual([{ key: 2 }]);
});

test("trusted SQL with alternatives cannot change sibling conditions", async () => {
  const selected = compileView(
    { ...query, scope: "open", where: all(rule("owner", "eq", "A")) },
    {
      ...options,
      tieBreak: asc(items.key),
      scopes: { open: sql`${items.key} = 1 or ${items.key} = 2` },
    },
  );
  const results = await db.select({ key: items.key }).from(items).where(selected.where);
  expect(results).toEqual([{ key: 2 }]);
});

test("tag membership accepts storage-specific predicates after validation", async () => {
  const fields: Record<string, DrizzleField> = {
    tags: {
      type: "tags",
      column: items.tags,
      operators: ["all"],
      values: ["cold", "hot"],
      predicate: ({ values }, target) => sql`${target} @> ${sql.param(values)}::text[]`,
    },
  };
  expect(await ids(all(rule("tags", "all", "hot", "cold")), fields)).toEqual([1]);
  await expect(ids(all(rule("tags", "all", "private")), fields)).rejects.toThrow(ViewsError);
  await expect(
    ids(all(rule("tags", "all", "cold")), { tags: { column: items.tags, type: "tags" } }),
  ).rejects.toThrow(ViewsError);
});

test("civil days before the year 1000 remain calendar dates in non-UTC zones", async () => {
  const fields = {
    historic: {
      type: "dateTime",
      zone: "Etc/GMT-2",
      column: sql`'0099-12-05 10:00Z'::timestamptz`,
    },
  } satisfies Record<string, DrizzleField>;
  expect(await ids(all(rule("historic", "on", "0099-12-05")), fields)).toEqual([1, 2, 3, 4]);
});

test("whole minor units and decimal integers use the indexed bigint column", async () => {
  await client.exec(`
    create table quotes (cents bigint primary key);
    insert into quotes select generate_series(-5000, 5000);
    analyze quotes;
  `);
  for (const [value, digits] of [
    ["-24.010", 2],
    ["-2401.00", 0],
  ] as const) {
    const condition = compileWhere(all(rule("cents", "eq", value)), {
      fields: { cents: { column: sql`cents`, type: "currency", minorDigits: digits } },
      now,
    });
    const plan = await db.execute(
      sql`explain (format json) select cents from quotes where ${condition}`,
    );
    expect(JSON.stringify(plan.rows)).toContain("Index Cond");
    const result = await db.execute(sql`select cents::text from quotes where ${condition}`);
    expect(result.rows).toEqual([{ cents: "-2401" }]);
  }
  expect(await ids(all(rule("price", "lt", "92233720368547758.08")))).toEqual([1, 2, 3, 4]);
  expect(await ids(all(rule("price", "lte", "40000.099")))).toEqual([2]);
});

test("an instant selects the full millisecond visible through a JavaScript Date", async () => {
  const fields = {
    time: {
      type: "dateTime",
      column: sql`'2027-01-03 12:00:00.123Z'::timestamptz +
        (array[-1, 0, 999, 1000])[${items.key}] * interval '1 microsecond'`,
    },
  } satisfies Record<string, DrizzleField>;
  const instant = "2027-01-03T12:00:00.123Z";
  expect(await ids(all(rule("time", "atInstant", instant)), fields)).toEqual([2, 3]);
  expect(await ids(all(rule("time", "beforeInstant", instant)), fields)).toEqual([1]);
  expect(await ids(all(rule("time", "afterInstant", instant)), fields)).toEqual([4]);
  expect(await ids(all(rule("time", "betweenInstants", instant, instant)), fields)).toEqual([2, 3]);
});

test("a clock turning back over midnight keeps both occurrences on their civil day", async () => {
  const fields = {
    time: {
      type: "dateTime",
      zone: "America/St_Johns",
      column: sql`(array['2006-10-29 02:29:59Z', '2006-10-29 02:30:30Z',
        '2006-10-29 02:31:00Z','2006-10-29 03:30:30Z']::timestamptz[])[${items.key}]`,
    },
  } satisfies Record<string, DrizzleField>;
  expect(await ids(all(rule("time", "on", "2006-10-29")), fields)).toEqual([2, 4]);
  expect(await ids(all(rule("time", "on", "2006-10-28")), fields)).toEqual([1, 3]);
  expect(await ids(all(rule("time", "before", "2006-10-29")), fields)).toEqual([1, 3]);
  expect(await ids(all(rule("time", "after", "2006-10-28")), fields)).toEqual([2, 4]);
});

test("a calendar can include days spilling into year 9999 and skip a missing day", async () => {
  expect(await ids(all(rule("day", "between", "9998-11-30", "9999-01-03")))).toEqual([]);
  const fields = { time: { ...options.fields.instant, zone: "Pacific/Apia" } };
  expect(await ids(all(rule("time", "on", "2011-12-30")), fields)).toEqual([]);
});
