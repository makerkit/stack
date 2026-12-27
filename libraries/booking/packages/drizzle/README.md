# @makerkit/booking-drizzle

Drizzle ORM adapter for [`@makerkit/booking`](../../README.md). Install it when your
application already talks to PostgreSQL through Drizzle: booking calls then run on
your Drizzle database and can join your Drizzle transactions. It wraps
[`@makerkit/booking-postgres`](../postgres/README.md), which owns the SQL schema and
the `makerkit-booking` migration CLI.

The package has two entry points:

- `@makerkit/booking-drizzle` exports `drizzleAdapter(db, options?)`.
- `@makerkit/booking-drizzle/schema` exports typed table definitions for read-only
  queries and joins.

## Install and create the adapter

```sh
pnpm add @makerkit/booking @makerkit/booking-drizzle @makerkit/booking-postgres drizzle-orm pg
pnpm exec makerkit-booking migrate --connection-string "$DATABASE_URL"
```

The second command installs the booking schema. To apply it through drizzle-kit
instead, see [Keep booking migrations SQL-owned](#keep-booking-migrations-sql-owned).

```ts
import { createBooking } from "@makerkit/booking";
import { drizzleAdapter } from "@makerkit/booking-drizzle";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
export const db = drizzle(pool);

const adapter = drizzleAdapter(db);

// Throws SCHEMA_OUTDATED when the migrations have not run.
await adapter.checkSchema();

export const booking = createBooking({ adapter });
```

Use `drizzleAdapter(db)` with your root Drizzle database, or
`drizzleAdapter(() => db)` for a request-local database, such as one created per
request on Cloudflare Workers. Construction performs no queries.

The optional second argument takes the same options as `postgresAdapter`:

| Option   | Default            | Purpose                                                 |
| -------- | ------------------ | ------------------------------------------------------- |
| `schema` | `"booking"`        | The schema that holds the booking tables.               |
| `clock`  | the database clock | A `Clock` for tests. Give `createBooking` the same one. |

The [PostgreSQL README](../postgres/README.md) describes both options, the startup
check and its errors.

## Join a Drizzle transaction

Pass the native transaction as `{ transaction: tx }` to make a booking part of your
own write. Keep it within its transaction callback and use the same database.

```ts
import type { BookingService } from "@makerkit/booking";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { pgTable, text } from "drizzle-orm/pg-core";

const orders = pgTable("orders", {
  id: text("id").primaryKey(),
  tenantId: text("tenant_id").notNull(),
  bookingId: text("booking_id").notNull(),
});

type Database = NodePgDatabase;
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

interface Order {
  tenantId: string;
  orderId: string;
  bookingTypeId: string;
  startsAt: string;
}

async function bookWithOrder(db: Database, booking: BookingService<Transaction>, order: Order) {
  return db.transaction(async (tx) => {
    const appointment = await booking.forTenant(order.tenantId).bookings.create(
      {
        bookingTypeId: order.bookingTypeId,
        startsAt: order.startsAt,
        idempotencyKey: order.orderId,
      },
      { transaction: tx },
    );

    await tx
      .insert(orders)
      .values({ id: order.orderId, tenantId: order.tenantId, bookingId: appointment.id });

    return appointment;
  });
}
```

If the insert fails, the booking rolls back too. A refused booking throws a
`BookingError` such as `SLOT_UNAVAILABLE`, which rolls back your rows unless you
catch it inside the callback.

`client.transaction(fn)` and `adapter.transaction(fn)` own their transaction
instead. Their callbacks may run repeatedly during
retries, so keep external side effects outside them.

## Transaction behaviour

For node-postgres, construct the root database with `drizzle(pool)`. A bare
`pg.Client` is rejected with `VALIDATION_FAILED` / `invalid_source`: use a Pool.
Owned transactions check out one client and handle connection error events, verify
the COMMIT tag, and discard uncertain connections. Native application SQL aborts
with SQLSTATE 40001 or 40P01 replay the complete callback, at most three times.
Database errors crossing the adapter boundary are sanitized to `BookingError`.
Native handles, nested handles, builders, and prepared queries expire when the
composition settles, including handles retained from a previous retry attempt.
Application callback errors are preserved and do not trigger retries solely
because they have a SQLSTATE-like `code` property.

Joined reads and command savepoints share one queue per native transaction,
including across separately constructed adapters. A failed sibling rolls back
only its own command. Await all work before the callback settles. Finish a nested
transaction before reusing its outer handle. Application SQL runs outside this queue.

## Query booking tables

Booking tables exported by `@makerkit/booking-drizzle/schema` support typed reads
and joins. They describe storage and do not install the database schema. They do
not enforce authorization or read-only access: typed writes bypass booking command
invariants. Application joins must match both `tenantId` and the entity identifier.
String-mode timestamps in direct Drizzle results retain the storage representation.

```ts
import { bookings, bookingTypes } from "@makerkit/booking-drizzle/schema";
import { and, eq, gte } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

async function listUpcoming(db: NodePgDatabase, tenantId: string, from: string) {
  return db
    .select({
      id: bookings.id,
      startsAt: bookings.startsAt,
      status: bookings.status,
      type: bookingTypes.name,
    })
    .from(bookings)
    .innerJoin(
      bookingTypes,
      and(
        eq(bookings.tenantId, bookingTypes.tenantId),
        eq(bookings.bookingTypeId, bookingTypes.id),
      ),
    )
    .where(and(eq(bookings.tenantId, tenantId), gte(bookings.startsAt, from)))
    .orderBy(bookings.startsAt);
}
```

The entry exports `resources`, `resourceBlocks`, `schedules`, `scheduleRules`, `scheduleOverrides`,
`bookingTypes`, `bookingTypeAssignments`, `bookings`, `allocations`, `attendees`,
`bookingEvents`, `idempotencyKeys`, `schemaMigrations`, `bookingEventHeads` and
`bookingWebhookCursors` for the default `booking` schema. For a custom schema,
`createBookingSchema({ schema })` returns the same tables.

Apply Booking migrations through version 3 before using this release. Direct reads of `resourceBlocks`
include private reasons and cancelled closures. Prefer `client.blocks.list` for a
calendar that only needs active intervals. To create or release a closure inside
a Drizzle transaction, pass `{ transaction: tx }` to `client.staff().blocks.create`
or `client.staff().blocks.cancel` after authorizing staff.

A hold stops reserving its slot at `holdExpiresAt`, but its row reads `held` until
`maintenance.expireHolds()` records the expiry. Treat a `held` booking whose
`holdExpiresAt` has passed as no longer reserved.

## Keep booking migrations SQL-owned

SQL migrations own the booking schema, including the `btree_gist` extension,
`allocations_no_overlap` exclusion constraint, the booking-overlap GiST index,
command function and grants. Drizzle
metadata cannot represent all these objects. Keep generation inputs separate from
runtime query imports, and explicitly allowlist application schemas for database
introspection. Both safeguards are required.

```ts
// db/app-schema.ts — drizzle-kit generation input; application tables only
import { pgTable, text } from "drizzle-orm/pg-core";

export const notes = pgTable("notes", {
  id: text("id").primaryKey(),
});
```

```ts
// db/runtime-schema.ts: runtime queries only, never a generation input.
// Re-export your own tables here as well: export * from "./app-schema";
export { bookings, bookingTypes } from "@makerkit/booking-drizzle/schema";
```

```ts
// drizzle.config.ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./db/app-schema.ts",
  out: "./drizzle",
  schemaFilter: ["public"],
  dbCredentials: { url: process.env.DATABASE_URL! },
});
```

Pin the migration and push connection's `search_path` to `public`, for example
by adding `options=-csearch_path%3Dpublic` to the PostgreSQL connection URL (use `&`
when the URL already has query parameters). Alternatively, schema-qualify every
application table in its DDL. `pgTable` emits unqualified CREATE TABLE statements;
`schemaFilter` only controls introspection. PostgreSQL's default `"$user", public`
search path puts a new app table in `booking` when the role is named `booking`
and that schema has been installed. Pin the path for later migrations and push,
including connections that create NEW application tables after booking installation.

For applications with several schemas, use an explicit allowlist such as
`schemaFilter: ['public', 'app']`. Exclude the configured booking schema, including
custom names such as `Booking_Custom`. Runtime queries can use
`createBookingSchema({ schema: 'Booking_Custom' })`; migration export and adapter
options must use that same name.

With the application configuration above, run:

```sh
# Generate the application baseline first.
drizzle-kit generate

# Append booking as a custom SQL migration in the same journal.
makerkit-booking export --drizzle-kit ./drizzle
# Custom schema alternative (run instead of the preceding export):
# makerkit-booking export --drizzle-kit ./drizzle --schema Booking_Custom

# Apply application and booking SQL through the migration runner.
drizzle-kit migrate

# After changing only db/app-schema.ts:
drizzle-kit generate
drizzle-kit migrate
```

The `makerkit-booking` executable comes from `@makerkit/booking-postgres`. Its
export appends a journal entry without adding booking objects to Drizzle's schema
snapshots. Run each script in one caller-owned transaction on one session at
READ COMMITTED. Drizzle's PostgreSQL migration runner supplies that transaction.

Export once per Booking schema version. For upgrades, run the same export command
in the existing migration directory with the original schema option. Keep earlier
SQL files and journal entries intact. The new entry checks the migration history
and applies pending versions. A repeated export of the current version is rejected.
Commit the generated SQL and journal together.

For disposable development databases, `drizzle-kit push` must use the same
application-only input and explicit schema allowlist. Push does not install booking;
apply its custom SQL migration first. Review application changes before using
push against your own database.

**Unsafe:** pointing `schema` at `db/runtime-schema.ts`, using a broad glob that
includes it, or re-exporting booking tables from `db/app-schema.ts`. In drizzle-kit
0.31.11, `schemaFilter: ['public']` does not stop `generate` from emitting exported
booking tables. The generated booking DDL lacks
`allocations_no_overlap`. Never use that generated DDL as a booking installer.
Pushing with booking tables in the input can mutate booking defaults, unique
constraints and primary keys. Including the booking schema in `schemaFilter`
can cause push to drop booking objects, including DROP SCHEMA CASCADE under
`--force`. Neither operation is a supported booking upgrade workflow.

## Development

The drizzle-kit workflow above is tested against the drizzle-kit 0.31.11 CLI and
the built booking CLI. From `libraries/booking/packages/drizzle` in the Stack
repository, after `pnpm build`:

```sh
TZ=UTC pnpm exec vp test run --project unit test/drizzle-kit-workflow.test.ts

# Requires STACK_TEST_DATABASE_URL pointing to a test PostgreSQL server.
pnpm exec vp test run --config test/fixtures/drizzle-kit/vite.config.ts
```

The second command creates guarded temporary databases. It applies the generated
baseline and booking custom SQL, migrates a later application change, then pushes
another application-only change. Catalog identities and definitions, migration
history, and the exclusion constraint must survive unchanged for both `booking`
and `Booking_Custom`. CI runs it against PostgreSQL 14, 16 and 18.
