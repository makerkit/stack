import { rescheduleBlockSource } from "./internal/reschedule-block-source.ts";
import { resourceBlocksSource } from "./internal/resource-blocks-source.ts";
import { defineMigrations } from "@makerkit/stack-kit/sql";
import { migrationSource } from "./internal/migration-source.ts";
import { defaultSchema } from "./internal/schema-name.ts";

/**
 * Booking's schema migrations for `migrate`, `plan`, `checkSchema` and `renderSql` from
 * `@makerkit/stack-kit/sql`. They install into the `booking` schema unless you pass `schema`,
 * which must not hold another Stack library's migrations: version 1 creates the
 * `schema_migrations` ledger with a plain `CREATE TABLE` and fails there (42P07).
 *
 * The core ledger records the SHA-256 checksum of the unrendered SQL. Keep this baseline
 * immutable after release and append new migrations for future changes.
 */
export const migrations = defineMigrations({
  namespace: "core",
  defaultSchema,
  placeholder: "__BOOKING_SCHEMA__",
  migrations: [
    { version: 1, name: "0001_init.sql", sql: migrationSource },
    { version: 2, name: "0002_resource_blocks.sql", sql: resourceBlocksSource },
    { version: 3, name: "0003_reschedule_block.sql", sql: rescheduleBlockSource },
  ],
});
