import { migrationSource } from "../../src/internal/migration-source.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";

/**
 * Renders canonical SQL for a dedicated schema (default: booking).
 * Test seam: production installs go through the kit migrator.
 * The SQL discovers and quotes the installed btree_gist namespace at execution time;
 * installers change search_path only transaction-locally and never relocate an extension.
 */
export function renderMigration(source: string = migrationSource, schema?: string): string {
  return source.replaceAll("__BOOKING_SCHEMA__", quoteSchemaName(schema));
}
