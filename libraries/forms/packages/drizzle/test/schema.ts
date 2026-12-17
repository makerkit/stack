import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";

/**
 * The schema this run installs Forms into. It is unique per run so that concurrent runs
 * and other suites sharing `STACK_TEST_DATABASE_URL` never touch each other's tables
 * (docs/conventions.md §9). Each test drops it afterwards.
 */
export const schema = `forms_it_${randomUUID().replaceAll("-", "").slice(0, 16)}`;

/** {@link schema} as a quoted identifier for Drizzle's `sql` template. */
export const schemaSql = sql.identifier(schema);
