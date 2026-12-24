# @makerkit/stack-kit

## 1.1.1

### Patch Changes

- Re-release the four 1.1.0 packages with resolved workspace and catalog dependency specifiers. No runtime or schema changes.

## 1.1.0

### Minor Changes

- Add `fromDrizzle` at `@makerkit/stack-kit/sql/drizzle` for Drizzle ORM's node-postgres, postgres.js and PGlite drivers. Pass a database to open transactions or a transaction to join the caller's writes. Driver errors retain their SQLSTATE codes. `drizzle-orm` is an optional peer dependency.
- Pass `statementSeparator: "--> statement-breakpoint"` to `renderSql` to generate a custom Drizzle migration file. The separator goes between top-level statements and leaves procedural SQL intact.
