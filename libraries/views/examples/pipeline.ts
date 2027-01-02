import { PGlite } from "@electric-sql/pglite";
import { and, asc, count, eq, sum } from "drizzle-orm";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { compileView } from "@makerkit/views/drizzle";

const client = new PGlite();
const db = drizzle(client);
const deals = pgTable("deals", {
  id: integer("id").primaryKey(),
  team: text("team").notNull(),
  stage: text("stage").notNull(),
  cents: integer("cents").notNull(),
});

await client.exec(`
  create table deals (
    id integer primary key, team text not null,
    stage text not null, cents integer not null
  );
  insert into deals values
    (1, 'north', 'lead',     4000010),
    (2, 'north', 'proposal', 5500000),
    (3, 'north', 'proposal', 4000009),
    (4, 'south', 'lead',     9000000);
`);

// The client sends field names and decimal strings.
const query = {
  version: 1,
  search: "",
  scope: "",
  where: {
    match: "all",
    rules: [{ field: "amount", operator: "gte", values: ["40000.10"] }],
  },
  sort: [{ id: "amount", desc: true }],
};

// The server supplies the column map and derives the team from the session.
const teamFromSession = "north";
const selection = compileView(query, {
  fields: { amount: { type: "currency", column: deals.cents, minorDigits: 2 } },
  sort: { amount: deals.cents },
  tieBreak: asc(deals.id),
  now: new Date(),
});
const visible = and(eq(deals.team, teamFromSession), selection.where);

const result = await db.transaction(
  async (tx) => {
    const page = await tx
      .select({ id: deals.id })
      .from(deals)
      .where(visible)
      .orderBy(...selection.orderBy)
      .limit(1);
    const totals = await tx
      .select({ stage: deals.stage, records: count(), cents: sum(deals.cents) })
      .from(deals)
      .where(visible)
      .groupBy(deals.stage)
      .orderBy(asc(deals.stage));
    return { page, totals };
  },
  { isolationLevel: "repeatable read", accessMode: "read only" },
);

console.log(result.page, result.totals);
await client.close();
