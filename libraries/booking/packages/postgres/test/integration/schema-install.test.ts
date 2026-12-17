import { randomBytes } from "node:crypto";
import {
  assertTestDatabaseName,
  getWorkerDatabaseUrl,
  quoteIdent,
  readTestDatabaseUrl,
  testDatabaseName,
  withClient,
  withDatabase,
} from "@makerkit/booking-testing/integration";
import { describe, expect, inject, it } from "vite-plus/test";
import { renderMigration } from "../helpers/render-migration.ts";
import { migrationSource } from "../../src/internal/migration-source.ts";

const tables = [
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
  "resources",
  "schedule_overrides",
  "schedule_rules",
  "schedules",
  "schema_migrations",
];

async function withScratchDatabase(run: (url: string) => Promise<void>): Promise<void> {
  const server = readTestDatabaseUrl(process.env);
  const name = testDatabaseName({ runId: randomBytes(8).toString("hex"), pkg: "schema_install" });
  assertTestDatabaseName(name);
  await withClient(server, (client) =>
    client.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`),
  );
  try {
    await run(withDatabase(server, name));
  } finally {
    assertTestDatabaseName(name);
    await withClient(server, (client) =>
      client.query(`DROP DATABASE ${quoteIdent(name)} WITH (FORCE)`),
    );
  }
}

describe("version-1 schema installation (PostgreSQL 14/16/18)", () => {
  it.each([undefined, "Booking_Custom", "Booking_Empty"])(
    "installs all tables and immediate constraints in schema %s",
    async (schema) => {
      await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
        await client.query("BEGIN");
        try {
          if (schema === "Booking_Empty") await client.query('CREATE SCHEMA "Booking_Empty"');
          const before = await client.query("SHOW search_path");
          await client.query(renderMigration(migrationSource, schema));
          const actual = schema ?? "booking";
          const result = await client.query<{ tablename: string }>(
            "SELECT tablename FROM pg_catalog.pg_tables WHERE schemaname = $1 ORDER BY tablename",
            [actual],
          );
          expect(result.rows.map((row) => row.tablename)).toEqual(tables);
          const constraint = await client.query(
            `SELECT c.condeferrable, c.condeferred, pg_catalog.pg_get_constraintdef(c.oid) AS definition
             FROM pg_catalog.pg_constraint c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
             WHERE n.nspname = $1 AND c.conname = 'allocations_no_overlap'`,
            [actual],
          );
          expect(constraint.rows).toHaveLength(1);
          expect(constraint.rows[0]).toMatchObject({ condeferrable: false, condeferred: false });
          expect(constraint.rows[0]?.definition).toContain("WHERE (blocking)");
          expect((await client.query("SHOW search_path")).rows).toEqual(before.rows);
          if (schema !== undefined) {
            expect(
              (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'booking'")).rows,
            ).toHaveLength(0);
          }
          // The immediate resource/schedule cycle supports create-resource, create-schedule, update-default.
          const s = quoteIdent(actual);
          await client.query(
            `INSERT INTO ${s}.resources (tenant_id, id, kind, name) VALUES ('t', 'r', 'person', 'Resource')`,
          );
          await client.query(
            `INSERT INTO ${s}.schedules (tenant_id, id, resource_id, name, time_zone) VALUES ('t', 's', NULL, 'Shared', 'UTC')`,
          );
          await client.query(
            `UPDATE ${s}.resources SET default_schedule_id = 's' WHERE tenant_id = 't' AND id = 'r'`,
          );
        } finally {
          await client.query("ROLLBACK");
        }
      });
    },
  );

  it("quotes an existing extension namespace and ignores an untrusted search_path", async () => {
    await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
      await client.query("BEGIN");
      try {
        const namespace = 'Extension_"Quoted';
        await client.query(`CREATE SCHEMA ${quoteIdent(namespace)}`);
        await client.query(`ALTER EXTENSION btree_gist SET SCHEMA ${quoteIdent(namespace)}`);
        await client.query("SET LOCAL search_path = pg_catalog");
        await client.query(renderMigration(migrationSource, "Extension_Test"));
        const extension = await client.query(
          `SELECT n.nspname FROM pg_catalog.pg_extension e
           JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'btree_gist'`,
        );
        expect(extension.rows).toEqual([{ nspname: namespace }]);
        expect((await client.query("SHOW search_path")).rows).toEqual([
          { search_path: "pg_catalog" },
        ]);
      } finally {
        await client.query("ROLLBACK");
      }
    });
  });

  it("provisions btree_gist in an extension-free guarded scratch database", async () => {
    await withScratchDatabase(async (url) => {
      await withClient(url, async (client) => {
        expect(
          (await client.query("SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'")).rows,
        ).toHaveLength(0);
        await client.query("BEGIN");
        try {
          await client.query(renderMigration());
          expect(
            (await client.query("SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'")).rows,
          ).toHaveLength(1);
        } finally {
          await client.query("ROLLBACK");
        }
      });
    });
  });

  it("sanitizes a missing extension file error without leaking its driver message", async () => {
    await withScratchDatabase(async (url) => {
      await withClient(url, async (client) => {
        // Inject the server's missing-file SQLSTATE without modifying server extension files.
        await client.query(`
          CREATE FUNCTION public.fail_extension_file() RETURNS event_trigger
          LANGUAGE plpgsql AS $fn$
          BEGIN
            RAISE EXCEPTION USING ERRCODE = '58P01', MESSAGE = 'private server extension path';
          END
          $fn$;
          CREATE EVENT TRIGGER fail_extension_file ON ddl_command_start
            WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION public.fail_extension_file();
        `);
        await client.query("BEGIN");
        try {
          await expect(client.query(renderMigration())).rejects.toMatchObject({
            code: "P0001",
            message: "btree_gist is required; ask a database administrator to provision it.",
            detail: "btree_gist_unavailable",
          });
        } finally {
          await client.query("ROLLBACK");
        }
        expect(
          (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'booking'")).rows,
        ).toHaveLength(0);
      });
    });
  });

  it("sanitizes missing-extension privilege failures and rolls back without weakening I2", async () => {
    await withScratchDatabase(async (url) => {
      await withClient(url, async (client) => {
        await client.query("CREATE TABLE public.unrelated (id integer)");
        await client.query("BEGIN");
        try {
          // Built-in unprivileged role avoids creating or changing any cluster-wide role.
          await client.query("SET LOCAL ROLE pg_read_all_data");
          await expect(client.query(renderMigration())).rejects.toMatchObject({
            code: "P0001",
            message: "btree_gist is required; ask a database administrator to provision it.",
            detail: "btree_gist_unavailable",
          });
        } finally {
          await client.query("ROLLBACK");
        }
        expect(
          (await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'booking'")).rows,
        ).toHaveLength(0);
        expect(
          (await client.query("SELECT 1 FROM pg_extension WHERE extname = 'btree_gist'")).rows,
        ).toHaveLength(0);
        expect((await client.query("SELECT * FROM public.unrelated")).rows).toEqual([]);
      });
    });
  });
});
