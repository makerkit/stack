import { validateSchemaName } from "@makerkit/stack-kit/sql";

/**
 * The schema holding the example's own tables, quoted for SQL. It defaults to
 * `vendor_demo`; the browser tests set `FIELDWORK_DEMO_SCHEMA` to one per run.
 */
export const demoSchema = `"${validateSchemaName(process.env.FIELDWORK_DEMO_SCHEMA, "vendor_demo")}"`;
