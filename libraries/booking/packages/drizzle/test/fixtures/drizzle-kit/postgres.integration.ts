import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { withWorkflow } from "./workflow.ts";

// Compare identity as well as definitions: dropping and recreating an object is not preservation.
async function bookingCatalog(client: Client, schema: string) {
  const relations = await client.query<Record<string, unknown>>(
    `SELECT c.oid, c.relname, c.relkind, c.relacl,
            CASE
              WHEN c.relkind IN ('i', 'I') THEN pg_get_indexdef(c.oid)
            END AS index_definition
     FROM pg_class AS c
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = $1
     ORDER BY c.relname`,
    [schema],
  );
  const columns = await client.query<Record<string, unknown>>(
    `SELECT c.relname, a.attname, a.atttypid, a.attnotnull,
            pg_get_expr(d.adbin, d.adrelid) AS column_default
     FROM pg_attribute AS a
     JOIN pg_class AS c ON c.oid = a.attrelid
     JOIN pg_namespace AS n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef AS d ON d.adrelid = c.oid AND d.adnum = a.attnum
     WHERE n.nspname = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY c.relname, a.attnum`,
    [schema],
  );
  const constraints = await client.query<Record<string, unknown>>(
    `SELECT c.oid, c.conname, c.contype, pg_get_constraintdef(c.oid) AS definition
     FROM pg_constraint AS c
     JOIN pg_namespace AS n ON n.oid = c.connamespace
     WHERE n.nspname = $1
     ORDER BY c.conname`,
    [schema],
  );
  const functions = await client.query<Record<string, unknown>>(
    `SELECT p.oid, p.proname, p.proacl, pg_get_functiondef(p.oid) AS definition
     FROM pg_proc AS p
     JOIN pg_namespace AS n ON n.oid = p.pronamespace
     WHERE n.nspname = $1
     ORDER BY p.proname`,
    [schema],
  );
  const migrations = await client.query<Record<string, unknown>>(
    `SELECT * FROM ${quoteIdent(schema)}.schema_migrations ORDER BY version`,
  );

  return {
    relations: relations.rows,
    columns: columns.rows,
    constraints: constraints.rows,
    functions: functions.rows,
    migrations: migrations.rows,
  };
}

async function expectInstalledBooking(client: Client, schema: string): Promise<void> {
  const result = await client.query<{ conname: string; contype: string }>(
    `SELECT c.conname, c.contype
     FROM pg_constraint AS c
     JOIN pg_namespace AS n ON n.oid = c.connamespace
     WHERE n.nspname = $1 AND c.conname = 'allocations_no_overlap'`,
    [schema],
  );
  expect(result.rows).toEqual([{ conname: "allocations_no_overlap", contype: "x" }]);

  // Name every SQL-owned table so a migration change fails with the table that drifted.
  // booking_events_pending is SQL-only (no Drizzle export); schema_migrations is the ledger.
  const tables = await client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename COLLATE "C"`,
    [schema],
  );
  expect(tables.rows.map((row) => row.tablename)).toEqual([
    "allocations",
    "attendees",
    "booking_event_heads",
    "booking_events",
    "booking_events_pending",
    "booking_type_assignments",
    "booking_types",
    "booking_webhook_cursors",
    "bookings",
    "idempotency_keys",
    "resource_blocks",
    "resources",
    "schedule_overrides",
    "schedule_rules",
    "schedules",
    "schema_migrations",
  ]);

  const ledger = await client.query<{ version: number }>(
    `SELECT version FROM ${quoteIdent(schema)}.schema_migrations ORDER BY version`,
  );
  expect(ledger.rows).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
}

// ADR-0016, DEC016, EC021. Only the guarded testing helper supplies the CLI database URL.
it.each(["booking", "Booking_Custom"])(
  "US010 migrates and pushes app changes without changing SQL-owned %s objects",
  async (schema) => {
    const databaseUrl = await getWorkerDatabaseUrl(inject);

    await withClient(databaseUrl, async (client) => {
      await withWorkflow(async (workflow) => {
        try {
          await workflow.useSchema("app-v1");
          await workflow.kit("generate");
          await workflow.exportBooking(schema);
          await workflow.kit("migrate", databaseUrl);
          await expectInstalledBooking(client, schema);
          await client.query("INSERT INTO public.us010_notes (id) VALUES ('preserved')");
          const before = await bookingCatalog(client, schema);

          await workflow.useSchema("app-v2");
          await workflow.kit("generate");
          await workflow.kit("migrate", databaseUrl);
          expect(await bookingCatalog(client, schema)).toEqual(before);

          await workflow.useSchema("app-v3");
          await workflow.kit("push", databaseUrl);
          await expectInstalledBooking(client, schema);
          const labels = await client.query(
            "SELECT schemaname FROM pg_tables WHERE tablename = 'us010_labels'",
          );
          expect(labels.rows).toEqual([{ schemaname: "public" }]);
          expect(await bookingCatalog(client, schema)).toEqual(before);
          const notes = await client.query("SELECT id, label, description FROM public.us010_notes");
          expect(notes.rows).toEqual([{ id: "preserved", label: null, description: null }]);

          await workflow.kit("push", databaseUrl);
          expect(await bookingCatalog(client, schema)).toEqual(before);
        } finally {
          await client.query("DROP TABLE IF EXISTS public.us010_notes, public.us010_labels");
          await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
          await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
        }
      });
    });
  },
  120_000,
);
