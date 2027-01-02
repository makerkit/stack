# MakerKit Views

![MakerKit Views · @makerkit/views](../../docs/artwork/views/views-wide.svg)

A sales rep filters for deals worth at least $40,000.10. The table shows one page,
the board splits the deals by stage, and the report totals every match. Views lets
all three use the same filter, even when the database stores amounts in cents.

[Try the example](#run-the-example) · [Choose an entry point](#choose-an-entry-point) · [Saved filters](#saved-filters) · [Matching rules](#matching-rules) · [API reference](https://makerkit.dev/docs/stack/api/views)

## Run the example

**Source preview.** Start from a Stack checkout that contains `libraries/views`.
Use Node.js 24.11 or later in the 24.x line and the pnpm version in the root
`package.json`. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/views...' build
node libraries/views/examples/pipeline.ts
```

The [pipeline example](examples/pipeline.ts) runs in memory with PGlite.
Deal 2 appears on the first page. The totals include one lead worth 4,000,010 cents
and one proposal worth 5,500,000 cents. Change the threshold to `"40000.09"`
to include a second proposal. The deal from the other team stays out.

To use this preview in a separate project, pack Views and its Stack Kit dependency
after the build. Use an empty directory for the archives.

```sh
packages=$(mktemp -d)
pnpm --dir libraries/stack-kit pack --pack-destination "$packages"
pnpm --dir libraries/views pack --pack-destination "$packages"
```

In the same shell, switch to your project's server package and run
`npm install "$packages"/*.tgz`. For the SQL examples, install
`drizzle-orm@^0.45.4` as well. Use the PostgreSQL driver already in your app.
Views creates no tables and needs no migration.

## Choose an entry point

| What your app needs                                        | Import                    | What you get                                                                                              |
| ---------------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------- |
| Check a filter or a saved definition before you use it     | `@makerkit/views`         | `validateGroup`, `validateQuery` and `validateDefinition` return validated values or throw a typed error. |
| Keep an existing URL format, sort or search implementation | `@makerkit/views/drizzle` | `compileWhere` turns a group into an optional PostgreSQL condition.                                       |
| Accept filters, search, a named scope and sorting together | `@makerkit/views/drizzle` | `compileView` returns `where` and `orderBy` for a Drizzle query.                                          |

The root entry point uses `@makerkit/stack-kit` for typed errors and works without
React or Drizzle. Your app owns the UI, joins, saved-view storage and permissions.
Always add the authenticated user's row restrictions, including for an empty filter.

For example, a stockroom can accept filters for the two bins its operator manages.
No database connection is needed to validate the group.

```ts
import { validateGroup } from "@makerkit/views";

const group = validateGroup(
  { match: "all", rules: [{ field: "bin", operator: "in", values: ["A7", "B4"] }] },
  { fields: { bin: { type: "relation", values: ["A7", "B4"] } } },
);
```

## Filter a table and its totals

Here a deals page accepts a minimum amount in dollars and stores amounts in cents. The amount column, the permitted operators, and the team come from the application. A client can submit a filter, but cannot choose a database column.

<!-- snippet:preamble -->

```ts
import { and, asc, count, eq, sql, sum } from "drizzle-orm";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { compileView, compileWhere } from "@makerkit/views/drizzle";

const deals = pgTable("deals", {
  id: text("id").primaryKey(),
  team: text("team").notNull(),
  stage: text("stage").notNull(),
  cents: integer("cents").notNull(),
});

declare const db: PgDatabase<PgQueryResultHKT>;
declare const teamFromSession: string;
declare const saved: unknown;
const fields = {
  amount: {
    type: "currency",
    column: deals.cents,
    minorDigits: 2,
    operators: ["gte", "between"],
  },
  stage: {
    type: "status",
    column: deals.stage,
    values: ["qualified", "proposal", "won"],
  },
} as const;
const now = new Date();
```

```ts
const selection = compileView(
  {
    version: 1,
    where: {
      match: "all",
      rules: [{ field: "amount", operator: "gte", values: ["40000"] }],
    },
    search: "",
    scope: "",
    sort: [{ id: "amount", desc: true }],
  },
  { fields, now, sort: { amount: deals.cents }, tieBreak: asc(deals.id) },
);

const visible = and(eq(deals.team, teamFromSession), selection.where);
const { page, totals } = await db.transaction(
  async (tx) => {
    const page = await tx
      .select()
      .from(deals)
      .where(visible)
      .orderBy(...selection.orderBy)
      .limit(25);
    const totals = await tx
      .select({ stage: deals.stage, records: count(), cents: sum(deals.cents) })
      .from(deals)
      .where(visible)
      .groupBy(deals.stage);
    return { page, totals };
  },
  { isolationLevel: "repeatable read", accessMode: "read only" },
);
```

The transaction lets both reads see the same database snapshot, even if someone moves a deal between them. Pass the same clock to every filter in a request. Use the host's pagination policy. A compound key can supply several final ordering expressions through `tieBreak`.

For a board, combine `visible` with the stage condition for each column. Give each column its own cursor or offset. Keep the totals query on `visible` so its counts include cards beyond the current page. For a calendar, combine the same selection with the visible date range.

## Keep an existing query

Use `compileWhere` when the application already handles sorting, search or URL parsing. It accepts a group with nested `all` and `any` conditions. An empty root `all` returns `undefined` so Drizzle can omit that predicate. Keep the caller's visibility predicate in every read.

For example, a scheduling app can select the visits that start today in its local time zone. An application can also bind a computed expression instead of a column.

```ts
const visits = pgTable("visits", {
  start: timestamp("starts_at", { withTimezone: true }).notNull(),
  end: timestamp("ends_at", { withTimezone: true }).notNull(),
});

const filter = compileWhere(
  {
    match: "all",
    rules: [
      { field: "start", operator: "during", values: ["today"] },
      { field: "finished", operator: "false", values: [] },
    ],
  },
  {
    fields: {
      start: { type: "dateTime", column: visits.start, zone: "Europe/London" },
      finished: {
        type: "boolean",
        column: (at) => sql`${visits.end} <= ${at.toISOString()}::timestamptz`,
      },
    },
    now,
  },
);
```

## Match a custom data model

For `tags` and `multi`, Drizzle handles `isNull` and `notNull` directly. Supply a
`predicate` for `any`, `all`, `none`, `empty` and `notEmpty`. Only offer the
operators your field implements.

This example uses PostgreSQL array overlap for products tagged with any of the
requested labels. An app with a join table could use a correlated `exists`
expression instead.

```ts
const products = pgTable("products", {
  labels: text("labels").array().notNull(),
});
const tagged = compileWhere(
  { match: "all", rules: [{ field: "tags", operator: "any", values: ["new", "sale"] }] },
  {
    now,
    fields: {
      tags: {
        type: "tags",
        operators: ["any"],
        column: products.labels,
        predicate: ({ values }, target) => sql`${target} && ${sql.param(values)}::text[]`,
      },
    },
  },
);
```

## Saved filters

The version 1 query follows the [MakerKit UI Filters](https://ui.makerkit.dev/docs/filters) shape. A legacy URL can keep its own parser and pass a group to `compileWhere`. Use a server-side field map with only the fields and operators available to this caller. A field's `validateValue` can narrow the accepted values further, for example to authorized relation IDs.

```ts
import { isViewsError, validateDefinition } from "@makerkit/views";

try {
  const view = validateDefinition(saved, { fields, sortKeys: ["amount"] });
  const current = compileView(view.query, {
    fields,
    now,
    sort: { amount: deals.cents },
    tieBreak: asc(deals.id),
  });
  // Combine current.where with the same mandatory visibility checks used for the page.
  const where = and(eq(deals.team, teamFromSession), current.where);
  await db
    .select()
    .from(deals)
    .where(where)
    .orderBy(...current.orderBy)
    .limit(25);
} catch (error) {
  if (!isViewsError(error, "INVALID_INPUT")) throw error;
  // Keep the stored view available for correction. Do not show unfiltered results.
}
```

Save the current search only when the user opts in. Set `query.search` to `""` when `includeSearch` is false. If a field disappears, show the owner the affected view and offer to replace its filters or delete it. Keep the record list closed until the user chooses a valid view.

Store the definition (`version`, `query`, `includeSearch`, optional `presentation`) alongside the app's own owner, visibility, name and revision. Supply a synchronous `parsePresentation` decoder that returns the decoded layout or throws on invalid input. Views converts any exception from that decoder to `INVALID_INPUT` and omits the decoder's error details. Check permissions and the saved revision in the write transaction. Validate again at read time because permissions and field definitions can change.

## Matching rules

- Use `validateGroup` or `validateQuery` for validation without SQL. Set `allowSearch`, `sortKeys` and `scopes` to match the capabilities the server offers. `compileView` derives these from the supplied `search` callback, `sort` map and `scopes` map. A named scope is an optional subset such as “mine”. The app always enforces row access separately.
- Text comparisons use PostgreSQL `ILIKE` with literal wildcards. Use `relation` or `user` for exact IDs. The `empty` operator includes the empty string and SQL null for text fields and for choices and IDs backed by Drizzle text, varchar or char columns. Set `blank: "null"` for null-only matching. UUID, native enum and computed choice expressions treat only SQL null as empty. Use a custom predicate for other representations.
- Send decimal values as strings. Set `minorDigits` for a column stored in minor units. Views compares whole scaled bounds within the signed 64-bit range using `bigint` so PostgreSQL can use an ordinary integer index. Fractional and larger bounds retain exact `numeric` comparisons.
- Bind `date` to a calendar date and `dateTime` to a timestamp with time zone. Use a trusted SQL expression to interpret a local timestamp in its storage zone. Calendar filters include every instant of the selected days in the configured zone, including repeated times. The default is UTC. Input dates and computed UTC bounds must stay within years 0001 through 9999.
- Instant comparisons require an explicit offset and use JavaScript millisecond precision. An instant ending in `.123Z` matches the entire millisecond, including a database timestamp ending in `.123456Z`. An inclusive upper bound includes that entire millisecond.
- Set `weekStart` to the same day as the UI clock, from Sunday (0) to Saturday (6). The default is Monday. Resolve application-specific presets such as a fiscal quarter to an inclusive `between` pair of calendar dates on the server before validation. The built-in `during` presets use calendar quarters.
- JSON accepts `hasKey`, `containsText`, `isNull` and `notNull`. SQL null and JSON null are distinct. JSON `empty` and `notEmpty` are unsupported. Array membership and whitespace can differ from local JavaScript evaluation because the compiler uses PostgreSQL key existence and the database's textual representation. Use server results when previewing a selection for a write.
- Groups default to depth 3 and 30 conditions. Set `limits` to restrict them or extend them up to depth 6 and 100 conditions. Unavailable fields, unsupported operators and invalid definitions throw `ViewsError` with code `INVALID_INPUT`.
- A live query changes as data changes. For a reviewed operation, freeze IDs and versions with [Bulk Operations](../bulk-operations/README.md). For a repeatable export, provide a frozen source to [Data Exports](../data-exports/README.md). Recheck permissions at execution.

## Related records and query budgets

Use `compileCondition` for one typed reader or `compilePredicate` for an in-memory
group. Define the same fields, time zone, calendar and allowed values on both
sides. Use `compileRelationship` for related rows and `relatedWhere` from
`@makerkit/views/drizzle` for the correlated query. Supply the authorized child
source **and** a scope that joins the current parent and checks tenant and row
access. Apply the parent policy separately. A count only includes matching
children. Every child matches an empty set vacuously. Require a positive count
as well when the rule needs at least one child.

Declare the numeric measures a caller can query. Use `numericAggregate` for
base-ten comparisons, and preserve decimal inputs as strings before parsing.
Use `textArrayPredicate` for PostgreSQL text arrays and `jsonInput: "text"`
when a JavaScript reader returns serialized JSON. Align text collation and
normalization with your database. The [parity fixtures](test/related.test.ts)
exercise both evaluators. Give named field periods a `calendarPeriod` in days,
weeks, months or business days, supply holidays and a zone, and invalidate
relative results at `nextCalendarChange`.

Set `limits.cost` to reject expensive queries before execution. This is a
structural budget in addition to the depth and condition caps. Check indexes,
set a database statement timeout and bound page sizes independently.

## Paging and sharing

Use `cursorPage` for an ordered scan. Give each key a direction, a row reader
and an `accept` validator. Finish with a non-null unique key. Bind `scope` to
the account, permission set, filter revision and sort. Rebuild the authorized
predicate for every page. A cursor is a position in an ordering and grants no
access. Use a database snapshot if the scan must stay consistent during edits.

Bind `savedViews` to the current actor and a transaction-backed `ViewStore`.
Implement `compareAndSet` as insert-only for a null revision or a conditional
update by tenant, ID and revision. Only owners can change a definition or
share it with up to 100 approved readers. Have `mayShare` verify membership.
Opening a shared view revalidates its fields against the reader's current
permissions. Your application owns retention, revocation and row visibility.
