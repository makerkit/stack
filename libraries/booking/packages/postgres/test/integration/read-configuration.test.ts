import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createScheduleReads } from "../../src/internal/reads/schedules.ts";
import { createBookingTypeReads } from "../../src/internal/reads/booking-types.ts";
import { migrationSource } from "../../src/internal/migration-source.ts";
import { renderMigration } from "../helpers/render-migration.ts";
import { seedLegacyTimestamp } from "../helpers/legacy-timestamp.ts";

const schema = "us014_configuration";
async function fixture(
  fn: (
    client: Client,
    executor: SqlExecutor,
    calls: { sql: string; params: unknown[] }[],
  ) => Promise<void>,
) {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(renderMigration(migrationSource, schema));
      for (const tenant of ["a", "b"]) {
        await client.query(
          `INSERT INTO us014_configuration.resources (tenant_id, id, kind, name)
          VALUES ($1, 'r', 'person', 'Host'), ($1, 'A', 'room', 'Room')`,
          [tenant],
        );
        await client.query(
          `INSERT INTO us014_configuration.schedules
          (tenant_id, id, resource_id, name, time_zone, created_at, updated_at) VALUES
          ($1, 'A', NULL, $1, 'Pacific/Chatham', '2025-11-02T01:30:00.123-04:00', '2025-11-02T01:30:00.987-05:00'),
          ($1, 'a', 'r', 'Personal', 'UTC', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ($1, 'z', NULL, 'Shared', 'UTC', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ($1, $1 || '-only', NULL, 'Private', 'UTC', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          [tenant],
        );
        await client.query(
          `INSERT INTO us014_configuration.schedule_rules
          (tenant_id, id, schedule_id, weekday, start_minute, end_minute) VALUES
          ($1, '1', 'A', 7, 600, 1440), ($1, '2', 'A', 1, 540, 600),
          ($1, '3', 'A', 1, 0, 540), ($1, '4', 'a', 2, 0, 1440)`,
          [tenant],
        );
        await client.query(
          `INSERT INTO us014_configuration.schedule_overrides
          (tenant_id, id, schedule_id, date, start_minute, end_minute) VALUES
          ($1, '1', 'A', '2026-02-11', 600, 1440), ($1, '2', 'A', '2026-02-10', NULL, NULL),
          ($1, '3', 'A', '2026-02-11', 0, 500)`,
          [tenant],
        );
        await client.query(
          `INSERT INTO us014_configuration.booking_types
          (tenant_id, id, name, duration_minutes, slot_interval_minutes, booking_window, created_at, updated_at) VALUES
          ($1, 'A', $1, 30, NULL, '{"kind":"rolling","days":30}', '2025-11-02T01:30:00.123-04:00', '2025-11-02T01:30:00.987-05:00'),
          ($1, 'a', 'Interval', 60, 15, '{"kind":"rolling","days":0}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ($1, 'z', 'Empty', 30, 30, '{"kind":"rolling","days":10}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
          ($1, $1 || '-only', 'Private', 30, 30, '{"kind":"rolling","days":10}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
          [tenant],
        );
        await client.query(
          `INSERT INTO us014_configuration.booking_type_assignments
          (tenant_id, booking_type_id, resource_id, schedule_id) VALUES
          ($1, 'A', 'r', NULL), ($1, 'A', 'A', 'A')`,
          [tenant],
        );
      }
      // Colliding parent and child IDs carry distinct tenant data (R5).
      await client.query(
        "UPDATE us014_configuration.schedule_rules SET start_minute = 700 WHERE tenant_id = 'b' AND id = '1'",
      );
      const calls: { sql: string; params: unknown[] }[] = [];
      const executor: SqlExecutor = {
        async query<R>(sql: string, params: unknown[]) {
          calls.push({ sql, params });
          const result = await client.query(sql, params);
          return { rows: result.rows as R[] };
        },
      };
      await fn(client, executor, calls);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// ADR-0009/0016/0017; R5/R6; DEC019–022 and PRD DEC004. Real PostgreSQL only.
describe("configuration reads", () => {
  it("hydrates rules, closed dates and end minute 1440 deterministically (C7, C41/D2)", async () => {
    await fixture(async (client, executor, calls) => {
      const schedules = createScheduleReads(executor, schema);
      let baseline: unknown;
      for (const zone of ["UTC", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Chatham"]) {
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const result = await schedules.get({ tenantId: "a", id: "A" });
        expect(result).toMatchObject({
          name: "a",
          resourceId: null,
          createdAt: "2025-11-02T05:30:00.123Z",
          updatedAt: "2025-11-02T06:30:00.987Z",
          rules: [
            { weekday: 1, start: "00:00", end: "09:00" },
            { weekday: 1, start: "09:00", end: "10:00" },
            { weekday: 7, start: "10:00", end: "24:00" },
          ],
          overrides: [
            { date: "2026-02-10", intervals: [] },
            {
              date: "2026-02-11",
              intervals: [
                { start: "00:00", end: "08:20" },
                { start: "10:00", end: "24:00" },
              ],
            },
          ],
        });
        if (baseline === undefined) baseline = result;
        else expect(result).toEqual(baseline);
      }
      expect(await schedules.get({ tenantId: "b", id: "A" })).toMatchObject({
        name: "b",
        rules: [{}, {}, { start: "11:40" }],
      });
      for (const id of ["missing", "b-only"])
        expect(await schedules.get({ tenantId: "a", id })).toBeNull();
      calls.length = 0;
      const page = await schedules.list({ tenantId: "a", limit: 2 });
      expect(page.items.map((s) => s.id)).toEqual(["A", "a"]);
      expect(calls).toHaveLength(1);
      for (const call of calls) {
        expect(call.sql).toMatch(/"tenant_id" = \$\d/);
        expect(call.params[0]).toBe("a");
      }
      const last = await schedules.list({ tenantId: "a", limit: 2, cursor: page.nextCursor! });
      expect(last.items.map((s) => s.id)).toEqual(["a-only", "z"]);
      expect(last.nextCursor).toBeNull();
      calls.length = 0;
      await schedules.list({ tenantId: "a", limit: 10 });
      expect(calls).toHaveLength(1);
    });
  });
  it("filters shared/resource roots, binds cursors to filters and skips empty child loads", async () => {
    await fixture(async (_client, executor, calls) => {
      const reads = createScheduleReads(executor, schema);
      expect(
        (await reads.list({ tenantId: "a", resourceId: "r", limit: 10 })).items.map((r) => r.id),
      ).toEqual(["a"]);
      expect(
        (await reads.list({ tenantId: "a", shared: false, limit: 10 })).items.map((r) => r.id),
      ).toEqual(["a"]);
      const shared = await reads.list({ tenantId: "a", shared: true, limit: 1 });
      expect(shared.items.map((r) => r.id)).toEqual(["A"]);
      expect(
        (
          await reads.list({ tenantId: "a", shared: true, limit: 10, cursor: shared.nextCursor! })
        ).items.map((r) => r.id),
      ).toEqual(["a-only", "z"]);
      for (const input of [
        { tenantId: "b", shared: true },
        { tenantId: "a", shared: false },
        { tenantId: "a", resourceId: "r", shared: true },
      ]) {
        await expect(
          reads.list({ ...input, limit: 10, cursor: shared.nextCursor! }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
      calls.length = 0;
      expect(await reads.list({ tenantId: "a", shared: true, resourceId: "r", limit: 10 })).toEqual(
        { items: [], nextCursor: null },
      );
      expect(calls).toHaveLength(1);
      expect(await reads.get({ tenantId: "a", id: "z" })).toMatchObject({
        rules: [],
        overrides: [],
      });
    });
  });
  it("hydrates sorted assignments and DEC004 null interval fallback across session time zones", async () => {
    await fixture(async (client, executor, calls) => {
      const reads = createBookingTypeReads(executor, schema);
      for (const zone of ["UTC", "Asia/Kolkata", "America/Los_Angeles"]) {
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        expect(await reads.get({ tenantId: "a", id: "A" })).toMatchObject({
          name: "a",
          slug: null,
          slotIntervalMinutes: 30,
          bookingWindow: { kind: "rolling", days: 30 },
          assignments: [
            { resourceId: "A", scheduleId: "A" },
            { resourceId: "r", scheduleId: null },
          ],
          createdAt: "2025-11-02T05:30:00.123Z",
          updatedAt: "2025-11-02T06:30:00.987Z",
        });
      }
      expect(await reads.get({ tenantId: "b", id: "A" })).toMatchObject({ name: "b" });
      expect(await reads.get({ tenantId: "a", id: "b-only" })).toBeNull();
      calls.length = 0;
      const first = await reads.list({ tenantId: "a", limit: 2 });
      expect(first.items.map((r) => r.id)).toEqual(["A", "a"]);
      expect(first.items[1]).toMatchObject({ slotIntervalMinutes: 15, assignments: [] });
      expect(calls).toHaveLength(1);
      for (const call of calls) {
        expect(call.sql).toMatch(/"tenant_id" = \$\d/);
        expect(call.params[0]).toBe("a");
      }
      const last = await reads.list({ tenantId: "a", limit: 2, cursor: first.nextCursor! });
      expect(last.items.map((r) => r.id)).toEqual(["a-only", "z"]);
      expect(last.nextCursor).toBeNull();
      await expect(
        reads.list({ tenantId: "b", limit: 2, cursor: first.nextCursor! }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      calls.length = 0;
      await reads.list({ tenantId: "a", limit: 10 });
      expect(calls).toHaveLength(1);
      calls.length = 0;
      expect(await reads.list({ tenantId: "empty", limit: 10 })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(calls).toHaveLength(1);
    });
  });
  // booking_window is NOT NULL since review DEC011(8); a JSON null can still be stored.
  it("rejects invalid booking windows and fractional-millisecond timestamps", async () => {
    await fixture(async (client, executor) => {
      const reads = createBookingTypeReads(executor, schema);
      for (const value of ["null", "[]", '{"kind":"fixed"}', '{"kind":"rolling","days":-1}']) {
        await client.query(
          "UPDATE us014_configuration.booking_types SET booking_window = $1::jsonb WHERE tenant_id = 'a' AND id = 'A'",
          [value],
        );
        for (const read of [
          () => reads.get({ tenantId: "a", id: "A" }),
          () => reads.list({ tenantId: "a", limit: 10 }),
        ]) {
          await expect(read()).rejects.toMatchObject({
            code: "ADAPTER_ERROR",
            details: { reason: "row_decode_failed", value: "booking_window" },
          });
        }
      }
      await client.query(
        "UPDATE us014_configuration.booking_types SET booking_window = '{\"kind\":\"rolling\",\"days\":30}' WHERE tenant_id = 'a' AND id = 'A'",
      );
      for (const table of ["schedules", "booking_types"]) {
        await seedLegacyTimestamp(client, {
          schema,
          table,
          column: "created_at",
          updateSql: `UPDATE us014_configuration.${table} SET created_at = '2026-02-10T00:00:00.123001Z' WHERE tenant_id = 'a' AND id = 'A'`,
        });
        const reader = table === "schedules" ? createScheduleReads(executor, schema) : reads;
        await expect(reader.get({ tenantId: "a", id: "A" })).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: "created_at" },
        });
      }
    });
  });
});
