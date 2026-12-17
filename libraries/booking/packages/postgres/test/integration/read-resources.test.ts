import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createResourceReads } from "../../src/internal/reads/resources.ts";
import { migrationSource } from "../../src/internal/migration-source.ts";
import { renderMigration } from "../helpers/render-migration.ts";
import { seedLegacyTimestamp } from "../helpers/legacy-timestamp.ts";

const schema = "us013_resources";
function executor(client: Client): SqlExecutor {
  return {
    async query<R>(sql: string, params: unknown[]) {
      const result = await client.query(sql, params);
      return { rows: result.rows as R[] };
    },
  };
}
async function fixture(fn: (client: Client) => Promise<void>) {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(renderMigration(migrationSource, schema));
      for (const tenant of ["a", "b"]) {
        await client.query(
          `INSERT INTO us013_resources.resources
          (tenant_id, id, kind, name, metadata, created_at, updated_at, archived_at)
          VALUES ($1, 'A', 'person', $1, '{"nested":[null,true,1,{"key":"value"}]}', $2, $3, $4),
                 ($1, 'a', 'room', 'Room', '{}', $2, $3, NULL),
                 ($1, 'z', 'person', 'Host', '{}', $2, $3, NULL),
                 ($1, $1 || '-only', 'person', 'Private', '{}', $2, $3, NULL)`,
          [
            tenant,
            "2025-11-02T01:30:00.123-04:00",
            "2025-11-02T01:30:00.987-05:00",
            "2026-02-10T09:00:00.000+05:45",
          ],
        );
      }
      await client.query(`INSERT INTO us013_resources.schedules (tenant_id, id, name, time_zone)
        VALUES ('a', 'shared', 'Shared', 'UTC')`);
      await client.query(`UPDATE us013_resources.resources SET default_schedule_id = 'shared'
        WHERE tenant_id = 'a' AND id = 'A'`);
      await fn(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// ADR-0009/0016; DEC019/021/022; R5/R6. Real PostgreSQL 14/16/18 only.
describe("resource reads", () => {
  it("scopes get/list to tenants and keeps C-ordered keyset pages after deletion", async () => {
    await fixture(async (client) => {
      const reads = createResourceReads(executor(client), schema);
      expect(await reads.get({ tenantId: "a", id: "b-only" })).toBeNull();
      expect(await reads.get({ tenantId: "a", id: "missing" })).toBeNull();
      expect(await reads.get({ tenantId: "a", id: "A" })).toMatchObject({
        tenantId: "a",
        name: "a",
        defaultScheduleId: "shared",
      });
      expect(await reads.get({ tenantId: "b", id: "A" })).toMatchObject({
        tenantId: "b",
        name: "b",
        defaultScheduleId: null,
      });
      const first = await reads.list({ tenantId: "a", limit: 2 });
      expect(first.items.map((r) => r.id)).toEqual(["A", "a"]);
      expect(first.nextCursor).not.toBeNull();
      await client.query(
        "DELETE FROM us013_resources.resources WHERE tenant_id = 'a' AND id = 'a'",
      );
      const last = await reads.list({ tenantId: "a", limit: 2, cursor: first.nextCursor! });
      expect(last.items.map((r) => r.id)).toEqual(["a-only", "z"]);
      expect(last.nextCursor).toBeNull();
      const people = await reads.list({ tenantId: "b", kind: "person", limit: 1 });
      expect(people.items.map((r) => r.id)).toEqual(["A"]);
      expect(
        (
          await reads.list({ tenantId: "b", kind: "person", limit: 10, cursor: people.nextCursor! })
        ).items.map((r) => r.id),
      ).toEqual(["b-only", "z"]);
      await expect(
        reads.list({ tenantId: "a", kind: "person", limit: 1, cursor: people.nextCursor! }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        reads.list({ tenantId: "b", kind: "room", limit: 1, cursor: people.nextCursor! }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await reads.list({ tenantId: "a", kind: "absent", limit: 1 })).toEqual({
        items: [],
        nextCursor: null,
      });
    });
  });
  it("round-trips DST-fold instants and unusual offsets across session time zones (R6)", async () => {
    await fixture(async (client) => {
      const reads = createResourceReads(executor(client), schema);
      let baseline: unknown;
      for (const zone of ["UTC", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Chatham"]) {
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const row = await reads.get({ tenantId: "a", id: "A" });
        expect(row).toMatchObject({
          createdAt: "2025-11-02T05:30:00.123Z",
          updatedAt: "2025-11-02T06:30:00.987Z",
          archivedAt: "2026-02-10T03:15:00.000Z",
          metadata: { nested: [null, true, 1, { key: "value" }] },
        });
        if (baseline === undefined) baseline = row;
        else expect(row).toEqual(baseline);
      }
    });
  });
  it("rejects sub-ms timestamps before driver truncation and incompatible metadata", async () => {
    await fixture(async (client) => {
      const reads = createResourceReads(executor(client), schema);
      for (const column of ["created_at", "updated_at", "archived_at"]) {
        await seedLegacyTimestamp(client, {
          schema,
          table: "resources",
          column,
          updateSql: `UPDATE us013_resources.resources SET ${column} = '2026-02-10T09:00:00.123001Z'
            WHERE tenant_id = 'a' AND id = 'z'`,
        });
        await expect(reads.get({ tenantId: "a", id: "z" })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: column },
        });
        await expect(reads.list({ tenantId: "a", limit: 10 })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
        });
        await client.query(`UPDATE us013_resources.resources SET ${column} = '2026-02-10T09:00:00.123Z'
          WHERE tenant_id = 'a' AND id = 'z'`);
      }
      for (const metadata of ["null", "[]", '"text"']) {
        await client.query(
          "UPDATE us013_resources.resources SET metadata = $1::jsonb WHERE tenant_id = 'a' AND id = 'z'",
          [metadata],
        );
        await expect(reads.get({ tenantId: "a", id: "z" })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: "metadata" },
        });
      }
    });
  });
});
