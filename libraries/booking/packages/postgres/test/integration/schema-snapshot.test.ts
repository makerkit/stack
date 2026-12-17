import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Client } from "pg";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { describe, expect, inject, it } from "vite-plus/test";
import { migrate } from "../helpers/session.ts";
import { catalogSnapshot, releaseCatalogSnapshotPath } from "../helpers/catalog-snapshot.ts";

async function withSchema(run: (client: Client, schema: string) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    const schema = `Snapshot_${randomUUID().replaceAll("-", "")}`;
    try {
      await migrate({ client, schema });
      await run(client, schema);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`);
    }
  });
}

describe("DEC004 release catalog snapshot on PostgreSQL 14/16/18", () => {
  it("matches the reviewed fixture, including I1/I2/I3 and tenant-composite FKs", async () => {
    await withSchema(async (client, schema) => {
      const fixture = await readFile(releaseCatalogSnapshotPath, "utf8");
      expect(await catalogSnapshot(client, schema)).toBe(fixture);
      // Capture is read-only and restores the caller's deparsing context.
      const before = (await client.query("SHOW search_path")).rows;
      expect(await catalogSnapshot(client, schema)).toBe(fixture);
      expect((await client.query("SHOW search_path")).rows).toEqual(before);
    });
  });

  it.each([
    "CHECK",
    "exclusion predicate",
    "index",
    "foreign key",
    "column default",
    "nullability",
  ])("detects a changed %s without rewriting the fixture", async (change) => {
    await withSchema(async (client, schema) => {
      const fixture = await readFile(releaseCatalogSnapshotPath, "utf8");
      expect(await catalogSnapshot(client, schema)).toBe(fixture);
      const s = quoteIdent(schema);
      switch (change) {
        case "CHECK":
          await client.query(`ALTER TABLE ${s}.bookings DROP CONSTRAINT bookings_check,
              ADD CONSTRAINT bookings_check CHECK (ends_at >= starts_at)`);
          break;
        case "exclusion predicate": {
          const result = await client.query<{ definition: string }>(
            `
              SELECT pg_catalog.pg_get_constraintdef(con.oid, false) AS definition
              FROM pg_catalog.pg_constraint con
              JOIN pg_catalog.pg_namespace n ON n.oid = con.connamespace
              WHERE n.nspname = $1 AND con.conname = 'allocations_no_overlap'
            `,
            [schema],
          );
          const definition = result.rows[0]!.definition;
          const changed = definition.replace(
            /WHERE \(blocking\)$/,
            "WHERE (blocking AND resource_id <> 'ignored')",
          );
          expect(changed).not.toBe(definition);
          await client.query(`ALTER TABLE ${s}.allocations DROP CONSTRAINT allocations_no_overlap,
              ADD CONSTRAINT allocations_no_overlap ${changed}`);
          break;
        }
        case "index":
          await client.query(`DROP INDEX ${s}.bookings_starts_at_idx`);
          await client.query(
            `CREATE INDEX bookings_starts_at_idx ON ${s}.bookings (starts_at, tenant_id)`,
          );
          break;
        case "foreign key":
          await client.query(`ALTER TABLE ${s}.resources DROP CONSTRAINT resources_default_schedule_fk,
              ADD CONSTRAINT resources_default_schedule_fk FOREIGN KEY (tenant_id, default_schedule_id)
              REFERENCES ${s}.schedules (tenant_id, id) ON DELETE CASCADE`);
          break;
        case "column default":
          await client.query(`ALTER TABLE ${s}.bookings ALTER COLUMN version SET DEFAULT 2`);
          break;
        case "nullability":
          await client.query(`ALTER TABLE ${s}.resources ALTER COLUMN name DROP NOT NULL`);
          break;
      }
      expect(await catalogSnapshot(client, schema)).not.toBe(fixture);
      expect(await readFile(releaseCatalogSnapshotPath, "utf8")).toBe(fixture);
    });
  });
});
