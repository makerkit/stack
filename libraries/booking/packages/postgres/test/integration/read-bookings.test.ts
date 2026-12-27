import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createBookingReads } from "../../src/internal/reads/bookings.ts";
import { createEventReads } from "../../src/internal/reads/events.ts";
import { createIdempotencyReads } from "../../src/internal/reads/idempotency.ts";
import { migrations } from "../../src/migrations.ts";
import { renderMigration } from "../helpers/render-migration.ts";
import { seedLegacyTimestamp } from "../helpers/legacy-timestamp.ts";

const schema = "us015_reads";
const at = "2025-11-02T05:30:00.123Z";
const end = "2025-11-02T06:30:00.987Z";
const blockedStart = "2025-11-02T05:15:00.123Z";
const blockedEnd = "2025-11-02T06:45:00.987Z";

async function seedTenant(client: Client, tenant: string) {
  await client.query(
    `INSERT INTO us015_reads.resources (tenant_id, id, kind, name)
     VALUES ($1, 'r', 'person', 'Host'), ($1, 'z', 'room', 'Room');`,
    [tenant],
  );
  await client.query(
    `INSERT INTO us015_reads.booking_types (tenant_id, id, name, duration_minutes)
     VALUES ($1, 'bt', 'Visit', 60), ($1, 'other', 'Other', 30)`,
    [tenant],
  );
  await client.query(
    `INSERT INTO us015_reads.bookings
     (tenant_id, id, booking_type_id, status, starts_at, ends_at, metadata, created_at, updated_at, cancelled_at, cancellation_reason)
     VALUES
     ($1, 'A', 'bt', 'confirmed', $2, $3, jsonb_build_object('tenant', $1::text), $2, $3, NULL, NULL),
     ($1, 'B', 'bt', 'cancelled', $2, $3, '{}', $2, $3, $3, 'Changed'),
     ($1, 'C', 'other', 'confirmed', $3, '2025-11-02T07:00:00.987Z', '{}', $2, $3, NULL, NULL),
     ($1, $1 || '-only', 'bt', 'confirmed', '2026-02-10T09:00:00Z', '2026-02-10T10:00:00Z', '{}', $2, $3, NULL, NULL)`,
    [tenant, at, end],
  );
  await client.query(
    `INSERT INTO us015_reads.allocations
     (tenant_id, id, booking_id, resource_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, blocking)
     VALUES ($1, 'z', 'A', 'z', $2, $3, $4, $5, true),
       ($1, 'r', 'A', 'r', $2, $3, $4, $5, true),
       ($1, 'cancelled', 'B', 'r', $2, $3, $4, $5, false)`,
    [tenant, at, end, blockedStart, blockedEnd],
  );
  await client.query(
    `INSERT INTO us015_reads.attendees (ordinal, tenant_id, id, booking_id, name, email, time_zone, external_id, metadata)
     VALUES (1, $1, 'z', 'A', 'Last', 'last@example.test', NULL, NULL, '{}'),
       (0, $1, 'A', 'A', $1, 'first@example.test', 'Asia/Kathmandu', 'external', '{"contact":true}')`,
    [tenant],
  );
  await client.query(
    `INSERT INTO us015_reads.booking_events (sequence, tenant_id, id, booking_id, type, payload, occurred_at)
     VALUES (3, $1, 'z', 'A', 'rescheduled', '{"v":1}', $2),
       (2, $1, 'A', 'A', 'created', jsonb_build_object('tenant', $1::text), $2),
       (1, $1, 'earlier', 'A', 'created', '{}', '1969-01-01T00:00:00Z'),
       (4, $1, 'later', 'A', 'cancelled', '{}', $3)`,
    [tenant, at, end],
  );
  await client.query(
    `INSERT INTO us015_reads.idempotency_keys
     (tenant_id, scope, key, request_hash, booking_id, expires_at)
     VALUES ($1, 'create', 'live', $1, 'A', '9999-01-01T00:00:00.123Z'),
       ($1, 'create', 'expired', 'old', 'A', '2000-01-01T00:00:00Z'),
       ($1, 'other', 'live', 'other', 'B', '9999-01-01T00:00:00.123Z')`,
    [tenant],
  );
}

async function fixture(
  run: (
    client: Client,
    executor: SqlExecutor,
    calls: { sql: string; params: unknown[] }[],
  ) => Promise<void>,
) {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await client.query("BEGIN");
    try {
      for (const migration of migrations.migrations) {
        await client.query(renderMigration(migration.sql, schema));
      }
      await seedTenant(client, "a");
      await seedTenant(client, "b");
      const calls: { sql: string; params: unknown[] }[] = [];
      const executor: SqlExecutor = {
        async query<R>(sql: string, params: unknown[]) {
          calls.push({ sql, params });
          const result = await client.query(sql, params);
          return { rows: result.rows as R[] };
        },
      };
      await run(client, executor, calls);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

// ADR-0003/0009/0010/0011/0016; R5/R6; C30–31, C37/D5; N1–N4; DEC004/019–022.
describe("booking, blocking, history and claim reads on real PostgreSQL", () => {
  it("hydrates colliding tenant aggregates with deterministic children and unchanged DST instants (N1–N4, Q4)", async () => {
    await fixture(async (client, executor, calls) => {
      const reads = createBookingReads(executor, schema);
      let baseline: unknown;
      for (const zone of ["UTC", "America/Los_Angeles", "Asia/Kolkata", "Pacific/Chatham"]) {
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const result = await reads.get({ tenantId: "a", id: "A" });
        expect(result).toMatchObject({
          tenantId: "a",
          startsAt: at,
          endsAt: end,
          createdAt: at,
          updatedAt: end,
          cancellation: null,
          metadata: { tenant: "a" },
          allocations: [
            { resourceId: "r", blockedStartsAt: blockedStart, blockedEndsAt: blockedEnd },
            { resourceId: "z" },
          ],
          attendees: [
            {
              name: "a",
              role: "attendee",
              timeZone: "Asia/Kathmandu",
              externalId: "external",
              metadata: { contact: true },
            },
            { name: "Last", timeZone: null },
          ],
        });
        if (baseline === undefined) baseline = result;
        else expect(result).toEqual(baseline);
      }
      expect(await reads.get({ tenantId: "b", id: "A" })).toMatchObject({
        attendees: [{ name: "b" }, {}],
        metadata: { tenant: "b" },
      });
      expect(await reads.get({ tenantId: "a", id: "B" })).toMatchObject({
        cancellation: { at: end, reason: "Changed" },
        allocations: [{ resourceId: "r" }],
        attendees: [],
      });
      for (const id of ["b-only", "missing"]) {
        calls.length = 0;
        expect(await reads.get({ tenantId: "a", id })).toBeNull();
        expect(calls).toHaveLength(1);
      }
    });
  });
  it("paginates tied roots before children, survives deleted cursor rows, and binds all filters (R5)", async () => {
    await fixture(async (client, executor, calls) => {
      const reads = createBookingReads(executor, schema);
      const first = await reads.list({ tenantId: "a", limit: 1 });
      expect(first.items.map((row) => row.id)).toEqual(["A"]);
      expect(first.items[0]?.allocations).toHaveLength(2);
      expect(first.items[0]?.attendees).toHaveLength(2);
      expect(calls).toHaveLength(1);
      for (const call of calls) {
        expect(call.sql).toMatch(/"tenant_id" = \$\d/);
        expect(call.params[0]).toBe("a");
      }
      const second = await reads.list({ tenantId: "a", limit: 1, cursor: first.nextCursor! });
      expect(second.items.map((row) => row.id)).toEqual(["B"]);
      await client.query("DELETE FROM us015_reads.bookings WHERE tenant_id = 'a' AND id = 'B'");
      const last = await reads.list({ tenantId: "a", limit: 10, cursor: second.nextCursor! });
      expect(last.items.map((row) => row.id)).toEqual(["C", "a-only"]);
      expect(last.nextCursor).toBeNull();
      for (const changed of [
        { tenantId: "b" },
        { resourceId: "r" },
        { status: "confirmed" as const },
        { bookingTypeId: "bt" },
        { range: { startsAt: at, endsAt: end } },
      ]) {
        await expect(
          reads.list({ tenantId: "a", limit: 1, cursor: first.nextCursor!, ...changed }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
      const filtered = await reads.list({
        tenantId: "a",
        resourceId: "r",
        bookingTypeId: "bt",
        status: "confirmed",
        range: { startsAt: at, endsAt: end },
        limit: 10,
      });
      expect(filtered.items.map((row) => row.id)).toEqual(["A"]);
      calls.length = 0;
      expect(await reads.list({ tenantId: "empty", limit: 10 })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(calls).toHaveLength(1);
    });
  });
  it("orders root timestamps chronologically across epoch digit widths", async () => {
    await fixture(async (client, executor) => {
      // Explicit millisecond created_at/updated_at: the column default now() has microseconds,
      // which the decoder rejects by design (R6). Commands always write millisecond instants.
      await client.query(`INSERT INTO us015_reads.bookings
        (tenant_id, id, booking_type_id, status, starts_at, ends_at, created_at, updated_at)
        VALUES ('a', 'old', 'bt', 'confirmed', '1969-01-01', '1969-01-02', '1969-01-01', '1969-01-01'),
          ('a', 'middle', 'bt', 'confirmed', '2000-01-01', '2000-01-02', '2000-01-01', '2000-01-01')`);
      const page = await createBookingReads(executor, schema).list({ tenantId: "a", limit: 10 });
      expect(page.items.map((row) => row.id)).toEqual(["old", "middle", "A", "B", "C", "a-only"]);
    });
  });
  it.each([
    {
      label: "N1 New York spring gap",
      startsAt: "2026-03-08T01:30:00-05:00",
      endsAt: "2026-03-08T03:30:00-04:00",
    },
    {
      label: "N2 New York fold",
      startsAt: "2026-11-01T01:30:00-04:00",
      endsAt: "2026-11-01T01:30:00-05:00",
    },
    {
      label: "N3 Lord Howe half-hour fold",
      startsAt: "2026-04-05T01:45:00+11:00",
      endsAt: "2026-04-05T01:45:00+10:30",
    },
    {
      label: "N3 Kathmandu quarter-hour offset",
      startsAt: "2026-02-10T09:00:00+05:45",
      endsAt: "2026-02-10T10:00:00+05:45",
    },
    {
      label: "N3 Apia skipped date",
      startsAt: "2011-12-29T23:30:00-10:00",
      endsAt: "2011-12-31T00:30:00+14:00",
    },
    {
      label: "N4 Santiago midnight transition",
      startsAt: "2026-09-05T23:30:00-04:00",
      endsAt: "2026-09-06T01:30:00-03:00",
    },
  ])(
    "round-trips supplied instants without resolving wall times: $label",
    async ({ startsAt, endsAt }) => {
      await fixture(async (client, executor) => {
        await client.query(
          `UPDATE us015_reads.bookings SET starts_at = $1, ends_at = $2 WHERE tenant_id = 'a' AND id = 'C'`,
          [startsAt, endsAt],
        );
        const reads = createBookingReads(executor, schema);
        for (const zone of ["UTC", "Pacific/Chatham", "America/Santiago"]) {
          await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
          expect(await reads.get({ tenantId: "a", id: "C" })).toMatchObject({
            startsAt: new Date(startsAt).toISOString(),
            endsAt: new Date(endsAt).toISOString(),
          });
        }
      });
    },
  );
  it.each([
    { startsAt: "2025-11-02T06:00:00Z", endsAt: "2025-11-02T06:01:00Z", ids: ["A", "B"] },
    { startsAt: "2025-11-02T05:00:00Z", endsAt: "2025-11-02T07:30:00Z", ids: ["A", "B", "C"] },
    { startsAt: "2025-11-02T05:00:00Z", endsAt: at, ids: [] },
    { startsAt: end, endsAt: "2025-11-02T07:00:00.987Z", ids: ["C"] },
    { startsAt: "2025-11-02T05:15:00Z", endsAt: "2025-11-02T05:20:00Z", ids: [] },
  ])(
    "uses booked overlap, including containment counterexamples and adjacency: $startsAt",
    async ({ startsAt, endsAt, ids }) => {
      await fixture(async (_client, executor) => {
        const page = await createBookingReads(executor, schema).list({
          tenantId: "a",
          range: { startsAt, endsAt },
          limit: 10,
        });
        expect(page.items.map((row) => row.id)).toEqual(ids);
      });
    },
  );
  it.each([
    { startsAt: "2025-11-02T05:20:00Z", endsAt: "2025-11-02T05:25:00Z", count: 1 },
    { startsAt: "2025-11-02T06:35:00Z", endsAt: "2025-11-02T06:40:00Z", count: 1 },
    { startsAt: "2025-11-02T04:00:00Z", endsAt: "2025-11-02T08:00:00Z", count: 1 },
    { startsAt: "2025-11-02T04:00:00Z", endsAt: blockedStart, count: 0 },
    { startsAt: blockedEnd, endsAt: "2025-11-02T08:00:00Z", count: 0 },
  ])(
    "uses full buffers with overlap and half-open adjacency (C30–31, C37/D5): $startsAt",
    async ({ startsAt, endsAt, count }) => {
      await fixture(async (_client, executor, calls) => {
        const reads = createBookingReads(executor, schema);
        const range = { startMs: Date.parse(startsAt), endMs: Date.parse(endsAt) };
        const result = await reads.findBlocking({ tenantId: "a", resourceIds: ["r", "r"], range });
        expect(result.blocked).toEqual(
          count === 0
            ? []
            : [
                {
                  resourceId: "r",
                  bookingId: "A",
                  startMs: Date.parse(blockedStart),
                  endMs: Date.parse(blockedEnd),
                },
              ],
        );
        expect(
          (await reads.findBlocking({ tenantId: "empty", resourceIds: ["r"], range })).blocked,
        ).toEqual([]);
        calls.length = 0;
        expect(await reads.findBlocking({ tenantId: "a", resourceIds: [], range })).toEqual({
          blocked: [],
        });
        expect(calls).toHaveLength(0);
      });
    },
  );
  it("bounds dense resource scans and accepts an exact per-resource budget (C30–31, C37/D5)", async () => {
    await fixture(async (client, executor, calls) => {
      await client.query(
        `UPDATE us015_reads.resources SET capacity = 1000 WHERE tenant_id = 'a' AND id = 'r'`,
      );
      await client.query(
        `INSERT INTO us015_reads.bookings
        (tenant_id, id, booking_type_id, status, starts_at, ends_at, created_at, updated_at)
        SELECT 'a', 'dense-' || n, 'bt', 'confirmed', $1, $2, $1, $2
        FROM generate_series(1, 100) AS n`,
        [at, end],
      );
      await client.query(`INSERT INTO us015_reads.allocations
        (tenant_id, id, booking_id, resource_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, blocking, capacity_mode)
        SELECT 'a', id, id, 'r', starts_at, ends_at, starts_at, ends_at, false, 'shared'
        FROM us015_reads.bookings
        WHERE tenant_id = 'a' AND id LIKE 'dense-%'`);
      const reads = createBookingReads(executor, schema);
      const input = {
        tenantId: "a",
        range: { startMs: Date.parse(at), endMs: Date.parse(end) },
        resourceIds: ["r", "z", "empty", "r"],
      };

      const all = await reads.findBlocking(input);
      expect(all.blocked).toHaveLength(102);
      expect(await reads.findBlocking({ ...input, maxPerResource: 101 })).toEqual(all);
      await expect(reads.findBlocking({ ...input, maxPerResource: 2 })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "busy_ranges_too_large" },
      });

      // Overflow travels as a single diagnostic row, without any allocation.
      // Inspect the actual PostgreSQL plan as well as the driver result.
      const capped = calls.at(-1)!;
      const plan = await client.query(
        "EXPLAIN (ANALYZE, FORMAT JSON) " + capped.sql,
        capped.params,
      );
      expect(JSON.stringify(plan.rows[0])).toContain('"Node Type":"Limit"');
      const bounded = await client.query(capped.sql, capped.params);
      expect(bounded.rows).toMatchObject([{ overflow: true, resource_id: null }]);
    });
  });

  it("reads stable event order and tenant/scope/key-bound claims, hiding expired records", async () => {
    await fixture(async (client, executor) => {
      for (const zone of ["UTC", "Pacific/Chatham", "America/Los_Angeles"]) {
        await client.query("SELECT set_config('TimeZone', $1, true)", [zone]);
        const events = await createEventReads(executor, schema).list({
          tenantId: "a",
          bookingId: "A",
        });
        expect(events.events.map((event) => event.id)).toEqual(["earlier", "A", "z", "later"]);
        expect(events.events[1]).toMatchObject({ at, payload: { tenant: "a" } });
        const claims = createIdempotencyReads(executor, schema);
        expect(await claims.find({ tenantId: "a", scope: "create", key: "live" })).toEqual({
          scope: "create",
          key: "live",
          requestHash: "a",
          bookingId: "A",
          expiresAt: "9999-01-01T00:00:00.123Z",
        });
        expect(await claims.find({ tenantId: "b", scope: "create", key: "live" })).toMatchObject({
          requestHash: "b",
        });
        expect(await claims.find({ tenantId: "a", scope: "other", key: "live" })).toMatchObject({
          requestHash: "other",
          bookingId: "B",
        });
        for (const input of [
          { tenantId: "a", scope: "create", key: "expired" },
          { tenantId: "a", scope: "missing", key: "live" },
          { tenantId: "empty", scope: "create", key: "live" },
          { tenantId: "a", scope: "create", key: "missing" },
        ])
          expect(await claims.find(input)).toBeNull();
      }
      expect(
        await createEventReads(executor, schema).list({ tenantId: "empty", bookingId: "A" }),
      ).toEqual({ events: [] });
    });
  });
  it.each(["name", "email"])("rejects null legacy attendee %s (DEC004)", async (column) => {
    await fixture(async (client, executor) => {
      await client.query(
        `UPDATE us015_reads.attendees SET ${column} = NULL WHERE tenant_id = 'a' AND id = 'A'`,
      );
      const reads = createBookingReads(executor, schema);
      for (const run of [
        () => reads.get({ tenantId: "a", id: "A" }),
        () => reads.list({ tenantId: "a", limit: 1 }),
      ]) {
        await expect(run()).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: column },
        });
      }
    });
  });
  it("rejects sub-millisecond booking, allocation, event and claim instants (R6)", async () => {
    await fixture(async (client, executor) => {
      const bookingReads = createBookingReads(executor, schema);
      const cases = [
        {
          table: "bookings",
          column: "created_at",
          where: "id = 'A'",
          run: () => bookingReads.get({ tenantId: "a", id: "A" }),
        },
        {
          table: "allocations",
          column: "blocked_starts_at",
          where: "id = 'r'",
          run: () =>
            bookingReads.findBlocking({
              tenantId: "a",
              resourceIds: ["r"],
              range: { startMs: Date.parse(at), endMs: Date.parse(end) },
            }),
        },
        {
          table: "booking_events",
          column: "occurred_at",
          where: "id = 'A'",
          run: () => createEventReads(executor, schema).list({ tenantId: "a", bookingId: "A" }),
        },
        {
          table: "idempotency_keys",
          column: "expires_at",
          where: "key = 'live'",
          run: () =>
            createIdempotencyReads(executor, schema).find({
              tenantId: "a",
              scope: "create",
              key: "live",
            }),
        },
      ];
      for (const entry of cases) {
        await client.query("SAVEPOINT precision_fixture");
        await seedLegacyTimestamp(client, {
          schema,
          table: entry.table,
          column: entry.column,
          updateSql: `UPDATE us015_reads.${entry.table} SET ${entry.column} = ${entry.column} + interval '1 microsecond' WHERE tenant_id = 'a' AND ${entry.where}`,
        });
        await expect(entry.run()).rejects.toMatchObject({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: entry.column },
        });
        await client.query("ROLLBACK TO SAVEPOINT precision_fixture");
        await client.query("RELEASE SAVEPOINT precision_fixture");
      }
    });
  });
});
