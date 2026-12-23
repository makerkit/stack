# @makerkit/stack-kit

## 1.1.0

### Minor Changes

- fabed11: Add `fromDrizzle` at `@makerkit/stack-kit/sql/drizzle`, an executor over Drizzle ORM's node-postgres and postgres.js drivers. Pass a Drizzle database for a root executor whose transactions run through `db.transaction`, or the `tx` of a Drizzle transaction you opened to run a Stack library's writes in it with `inTransaction(fromDrizzle(tx))`. Savepoints, closed-transaction checks and rolled-back COMMIT detection behave as in the other adapters. Driver errors are rethrown with their SQLSTATE code instead of Drizzle's `DrizzleQueryError`. Drizzle's PGlite driver is refused with `INVALID_INPUT`; use `fromPGlite`. `drizzle-orm` is a new optional peer dependency.
