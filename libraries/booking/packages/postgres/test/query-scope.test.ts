import { describe, expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { decodeCursor, encodeCursor } from "../src/internal/cursor.ts";
import {
  createReadDatabase,
  executeRead,
  paginateQuery,
  tenantSelect,
} from "../src/internal/reads/compiler.ts";

// ADR-0016; R5; DEC006/DEC022. Future reader queries must use this same recording check.
const tables = [
  "resources",
  "schedules",
  "schedule_rules",
  "schedule_overrides",
  "booking_types",
  "booking_type_assignments",
  "bookings",
  "allocations",
  "attendees",
  "booking_events",
  "idempotency_keys",
] as const;
const tenantId = "tenant-' OR true -- 台北";
const db = createReadDatabase("CustomBooking");

function recorder() {
  const calls: { sql: string; params: unknown[] }[] = [];
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      return { rows: [] as R[] };
    },
  };
  return { executor, calls };
}

describe("compiled domain query tenant scope", () => {
  it.each(tables)("binds the tenant in %s", async (table) => {
    const { executor, calls } = recorder();
    const query = tenantSelect(db, table, tenantId).selectAll().compile();
    expect(calls).toEqual([]); // Compilation performs no transport I/O.
    await executeRead(executor, query);
    expect(calls).toEqual([{ sql: query.sql, params: [tenantId] }]);
    expect(query.sql).toContain(`from "CustomBooking"."${table}"`);
    expect(query.sql).toContain(`where "CustomBooking"."${table}"."tenant_id" = $1`);
    expect(query.sql).not.toContain(tenantId);
  });

  it.each([
    ["resources", "resources"],
    ["schedules", "schedules"],
    ["bookingTypes", "booking_types"],
  ] as const)("orders %s by C-collated ID with a bound key and lookahead", (collection, table) => {
    const context = { collection, tenantId, filters: {} };
    const cursor = encodeCursor(context, { id: "deleted-'row" });
    const query = paginateQuery(tenantSelect(db, table, tenantId).selectAll(), context, {
      cursor,
      limit: 2,
    }).compile();
    expect(query.sql).toContain('"id" collate "C" > $2::text collate "C"');
    expect(query.sql).toContain('order by "id" collate "C" asc limit $3');
    expect(query.parameters).toEqual([tenantId, "deleted-'row", 3]);
    expect(decodeCursor(cursor, context)).toEqual({ id: "deleted-'row" });
  });

  it("compares booking timestamp/ID tuples, including tied timestamps", async () => {
    const context = { collection: "bookings" as const, tenantId, filters: { status: "confirmed" } };
    const cursor = encodeCursor(context, { startsAt: "2026-11-16T12:00:00+08:00", id: "b" });
    const query = paginateQuery(
      tenantSelect(db, "bookings", tenantId).selectAll().where("status", "=", "confirmed"),
      context,
      { cursor, limit: 1000 },
    ).compile();
    expect(query.sql).toContain(
      '("starts_at", "id" collate "C") > ($3::timestamptz, $4::text collate "C")',
    );
    expect(query.sql).toContain('order by "starts_at" asc, "id" collate "C" asc limit $5');
    expect(query.parameters).toEqual([
      tenantId,
      "confirmed",
      "2026-11-16T04:00:00.000Z",
      "b",
      1001,
    ]);
    const { executor, calls } = recorder();
    await executeRead(executor, query);
    expect(calls[0]?.params).toEqual(query.parameters);
  });

  it("orders the first page without a cursor and rejects bounds/context before execution", () => {
    const ctx = { collection: "bookings" as const, tenantId, filters: {} };
    const root = tenantSelect(db, "bookings", tenantId).selectAll();
    expect(paginateQuery(root, ctx, { limit: 1 }).compile().parameters).toEqual([tenantId, 2]);
    expect(() => paginateQuery(root, ctx, { limit: 0 })).toThrow();
    expect(() =>
      paginateQuery(root, ctx, {
        limit: 1,
        cursor: encodeCursor(
          { ...ctx, tenantId: "other" },
          { startsAt: "2026-11-16T00:00:00Z", id: "a" },
        ),
      }),
    ).toThrow();
  });

  it("uses a non-executing driver and validates schema names", async () => {
    expect(createReadDatabase().selectFrom("resources").selectAll().compile().sql).toContain(
      '"booking"."resources"',
    );
    expect(() => createReadDatabase('booking";drop schema booking')).toThrow();
    await expect(tenantSelect(db, "resources", tenantId).selectAll().execute()).resolves.toEqual(
      [],
    );
  });

  it("forwards decoded rows and sanitizes unexpected transport failures", async () => {
    const query = tenantSelect(db, "resources", tenantId).select("id").compile();
    const executor: SqlExecutor = {
      async query<R>() {
        return { rows: [{ id: "a" }] as R[] };
      },
    };
    await expect(executeRead(executor, query)).resolves.toEqual({ rows: [{ id: "a" }] });
    const failing: SqlExecutor = {
      async query() {
        throw new Error("private connection string");
      },
    };
    await expect(executeRead(failing, query)).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "driver_error", value: "database" },
    });
  });
});
