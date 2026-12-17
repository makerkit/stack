// C-case fixtures exercise storage constraints only.
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { renderMigration } from "../helpers/render-migration.ts";
import { allocationTimes, insertAllocation, seedSchema } from "../fixtures/schema-seed.ts";

const schema = "Constraint_Tests";
const s = quoteIdent(schema);
const overlap = { code: "23P01", constraint: "allocations_no_overlap" };

async function withSchema(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(renderMigration(undefined, schema));
      await seedSchema(client, schema);
      await run(client);
    } finally {
      await client.query("ROLLBACK");
    }
  });
}

describe("raw PostgreSQL allocation constraints (I1/I2/I3; ADR-0003)", () => {
  it.each([
    { startsAt: allocationTimes.endsAt },
    { startsAt: "2026-02-10T10:00:00.000Z" },
    { blockedStartsAt: allocationTimes.endsAt, blockedEndsAt: allocationTimes.endsAt },
    { blockedStartsAt: "2026-02-10T10:00:00.000Z", blockedEndsAt: allocationTimes.endsAt },
    { blockedStartsAt: "2026-02-10T09:01:00.000Z" },
    { blockedEndsAt: "2026-02-10T09:29:00.000Z" },
  ])("C37/D5: rejects empty/inverted or non-containing allocation bounds: %j", async (bounds) => {
    await withSchema(async (client) => {
      await expect(
        insertAllocation(client, schema, { id: "invalid", ...bounds }),
      ).rejects.toMatchObject({
        code: "23514",
        table: "allocations",
      });
    });
  });

  it.each([allocationTimes.startsAt, "2026-02-10T08:59:00.000Z"])(
    "I1: rejects a booking ending at or before its start (%s)",
    async (endsAt) => {
      await withSchema(async (client) => {
        await expect(
          client.query(
            `INSERT INTO ${s}.bookings (tenant_id, id, booking_type_id, status, starts_at, ends_at)
             VALUES ('a', 'invalid', 'bt', 'confirmed', $1, $2)`,
            [allocationTimes.startsAt, endsAt],
          ),
        ).rejects.toMatchObject({ code: "23514", table: "bookings" });
      });
    },
  );

  it("C37: half-open adjacent allocations both succeed", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, { id: "first" });
      await insertAllocation(client, schema, {
        id: "adjacent",
        bookingId: "b2",
        startsAt: allocationTimes.endsAt,
        endsAt: "2026-02-10T10:00:00.000Z",
      });
      expect(
        (await client.query(`SELECT id FROM ${s}.allocations WHERE tenant_id = 'a'`)).rows,
      ).toHaveLength(2);
    });
  });

  it.each([
    { startsAt: allocationTimes.startsAt, endsAt: allocationTimes.endsAt },
    { startsAt: "2026-02-10T09:15:00.000Z", endsAt: "2026-02-10T09:45:00.000Z" },
  ])("C39/D7: identical or partial same-resource overlap fails: %j", async (bounds) => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, { id: "first" });
      await expect(
        insertAllocation(client, schema, { id: "conflict", bookingId: "b2", ...bounds }),
      ).rejects.toMatchObject(overlap);
    });
  });

  it("C30: stores explicitly supplied before-buffer bounds", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, {
        id: "buffered",
        startsAt: "2026-02-10T10:00:00.000Z",
        endsAt: "2026-02-10T11:00:00.000Z",
        blockedStartsAt: "2026-02-10T09:50:00.000Z",
      });
      const result = await client.query<{ start: string; end: string }>(
        `SELECT blocked_starts_at::text AS start, blocked_ends_at::text AS end
         FROM ${s}.allocations WHERE tenant_id = 'a' AND id = 'buffered'`,
      );
      // Compare instants independently of the session's timestamp text format/time zone.
      expect(new Date(result.rows[0]!.start).toISOString()).toBe("2026-02-10T09:50:00.000Z");
      expect(new Date(result.rows[0]!.end).toISOString()).toBe("2026-02-10T11:00:00.000Z");
    });
  });

  it.each([
    {
      blockedStartsAt: "2026-02-10T04:00:00.000Z",
      blockedEndsAt: "2026-02-10T05:15:00.000Z",
      startsAt: "2026-02-10T04:30:00.000Z",
      endsAt: "2026-02-10T04:45:00.000Z",
    },
    {
      blockedStartsAt: "2026-02-10T05:00:00.000Z",
      blockedEndsAt: "2026-02-10T06:15:00.000Z",
      startsAt: "2026-02-10T05:30:00.000Z",
      endsAt: "2026-02-10T05:45:00.000Z",
    },
  ])("C31: buffer-only overlap fails before/after the booked interval: %j", async (bounds) => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, {
        id: "buffered",
        startsAt: "2026-02-10T05:00:00.000Z",
        endsAt: "2026-02-10T05:15:00.000Z",
        blockedStartsAt: bounds.blockedStartsAt,
        blockedEndsAt: bounds.blockedEndsAt,
      });
      await expect(
        insertAllocation(client, schema, {
          id: "buffer-conflict",
          bookingId: "b2",
          startsAt: bounds.startsAt,
          endsAt: bounds.endsAt,
        }),
      ).rejects.toMatchObject(overlap);
    });
  });

  it("N6 database seam: shifts over its old range, then rejects overlap with another allocation", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, { id: "moving" });
      await insertAllocation(client, schema, {
        id: "other",
        bookingId: "b2",
        startsAt: "2026-02-10T10:00:00.000Z",
        endsAt: "2026-02-10T10:30:00.000Z",
      });
      const update = `UPDATE ${s}.allocations SET starts_at = $1, ends_at = $2,
        blocked_starts_at = $1, blocked_ends_at = $2 WHERE tenant_id = 'a' AND id = 'moving'
        RETURNING starts_at`;
      expect(
        (await client.query(update, ["2026-02-10T09:15:00.000Z", "2026-02-10T09:45:00.000Z"]))
          .rowCount,
      ).toBe(1);
      await expect(
        client.query(update, ["2026-02-10T09:45:00.000Z", "2026-02-10T10:15:00.000Z"]),
      ).rejects.toMatchObject(overlap);
    });
  });

  it("N7 database seam: cancellation permits rebooking; overlapping non-blocking rows cannot reactivate", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, { id: "cancelled" });
      await client.query(
        `UPDATE ${s}.bookings SET status = 'cancelled' WHERE tenant_id = 'a' AND id = 'b1'`,
      );
      await client.query(
        `UPDATE ${s}.allocations SET blocking = false WHERE tenant_id = 'a' AND id = 'cancelled'`,
      );
      await insertAllocation(client, schema, {
        id: "non-blocking",
        bookingId: "b3",
        blocking: false,
      });
      await insertAllocation(client, schema, { id: "replacement", bookingId: "b2" });
      expect(
        (await client.query(`SELECT id FROM ${s}.allocations WHERE tenant_id = 'a'`)).rows,
      ).toHaveLength(3);
      await expect(
        client.query(
          `UPDATE ${s}.allocations SET blocking = true WHERE tenant_id = 'a' AND id = 'cancelled'`,
        ),
      ).rejects.toMatchObject(overlap);
    });
  });

  it("C3/D3: fall-back clock labels store two distinct timestamptz instants", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, {
        id: "edt",
        startsAt: "2026-11-01T01:00:00-04:00",
        endsAt: "2026-11-01T01:30:00-04:00",
      });
      await insertAllocation(client, schema, {
        id: "est",
        bookingId: "b2",
        startsAt: "2026-11-01T01:00:00-05:00",
        endsAt: "2026-11-01T01:30:00-05:00",
      });
      const result = await client.query<{
        instant: Date;
        label: string;
      }>(`SELECT starts_at AS instant,
        to_char(starts_at AT TIME ZONE 'America/New_York', 'YYYY-MM-DD HH24:MI') AS label
        FROM ${s}.allocations WHERE tenant_id = 'a' ORDER BY starts_at`);
      expect(result.rows.map((row) => row.instant.toISOString())).toEqual([
        "2026-11-01T05:00:00.000Z",
        "2026-11-01T06:00:00.000Z",
      ]);
      expect(result.rows.map((row) => row.label)).toEqual(["2026-11-01 01:00", "2026-11-01 01:00"]);
    });
  });
});

describe("tenant-leading keys and nullable shared schedules (ADR-0007/0017)", () => {
  it("allows identical IDs and intervals in different tenants and resources", async () => {
    await withSchema(async (client) => {
      await insertAllocation(client, schema, { id: "same" });
      await insertAllocation(client, schema, { id: "same", tenantId: "b" });
      await insertAllocation(client, schema, { id: "room", resourceId: "r2" });
      expect(
        (
          await client.query(
            `SELECT tenant_id, id FROM ${s}.allocations WHERE tenant_id IN ('a', 'b')`,
          )
        ).rows,
      ).toHaveLength(3);
    });
  });

  it("shares a nullable-resource schedule as defaults and assignments; nullable references remain valid", async () => {
    await withSchema(async (client) => {
      await client.query(
        `UPDATE ${s}.resources SET default_schedule_id = 'shared' WHERE tenant_id = 'a' AND id IN ('r', 'r2')`,
      );
      await client.query(`INSERT INTO ${s}.booking_type_assignments (tenant_id, booking_type_id, resource_id, schedule_id)
        VALUES ('a', 'bt', 'r', 'shared'), ('a', 'bt', 'r2', 'shared'), ('a', 'bt', 'a-resource', NULL)`);
      expect(
        (
          await client.query(
            `SELECT resource_id FROM ${s}.schedules WHERE tenant_id = 'a' AND id = 'shared'`,
          )
        ).rows,
      ).toEqual([{ resource_id: null }]);
      expect(
        (
          await client.query(
            `SELECT resource_id FROM ${s}.booking_type_assignments WHERE tenant_id = 'a'`,
          )
        ).rows,
      ).toHaveLength(3);
    });
  });

  it.each([
    `UPDATE ${s}.resources SET default_schedule_id = 'b-schedule' WHERE tenant_id = 'a' AND id = 'r'`,
    `INSERT INTO ${s}.schedules (tenant_id, id, resource_id, name, time_zone) VALUES ('a', 'bad', 'b-resource', 'Bad', 'UTC')`,
    `INSERT INTO ${s}.schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute) VALUES ('a', 'bad', 'b-schedule', 1, 0, 60)`,
    `INSERT INTO ${s}.schedule_overrides (tenant_id, id, schedule_id, date) VALUES ('a', 'bad', 'b-schedule', '2026-02-10')`,
    `INSERT INTO ${s}.booking_type_assignments (tenant_id, booking_type_id, resource_id) VALUES ('a', 'b-type', 'r')`,
    `INSERT INTO ${s}.booking_type_assignments (tenant_id, booking_type_id, resource_id) VALUES ('a', 'bt', 'b-resource')`,
    `INSERT INTO ${s}.booking_type_assignments (tenant_id, booking_type_id, resource_id, schedule_id) VALUES ('a', 'bt', 'r', 'b-schedule')`,
    `INSERT INTO ${s}.bookings (tenant_id, id, booking_type_id, status, starts_at, ends_at) VALUES ('a', 'bad', 'b-type', 'confirmed', '2026-02-10T09:00Z', '2026-02-10T09:30Z')`,
    `INSERT INTO ${s}.attendees (ordinal, tenant_id, id, booking_id) VALUES (0, 'a', 'bad', 'b-booking')`,
  ])("rejects a cross-tenant FK even when its target exists: %s", async (query) => {
    await withSchema(async (client) => {
      await expect(client.query(query)).rejects.toMatchObject({ code: "23503" });
    });
  });

  it.each([{ bookingId: "b-booking" }, { resourceId: "b-resource" }])(
    "rejects cross-tenant allocation FKs: %j",
    async (reference) => {
      await withSchema(async (client) => {
        await expect(
          insertAllocation(client, schema, { id: "bad", ...reference }),
        ).rejects.toMatchObject({ code: "23503", table: "allocations" });
      });
    },
  );
});

describe("wall-clock bounds (C3/D3, C41/D2)", () => {
  it.each([
    [-1, 60],
    [1440, 1440],
    [0, 0],
    [0, 1441],
    [600, 600],
    [1380, 60],
  ])("C3/D3: weekly rules reject invalid/cross-midnight minutes %i–%i", async (start, end) => {
    await withSchema(async (client) => {
      await expect(
        client.query(
          `INSERT INTO ${s}.schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute)
        VALUES ('a', 'bad', 'shared', 1, $1, $2)`,
          [start, end],
        ),
      ).rejects.toMatchObject({ code: "23514", table: "schedule_rules" });
    });
  });

  it.each([0, 8])("rejects invalid weekday %i", async (weekday) => {
    await withSchema(async (client) => {
      await expect(
        client.query(
          `INSERT INTO ${s}.schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute)
        VALUES ('a', 'bad', 'shared', $1, 0, 60)`,
          [weekday],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });

  it.each([
    [null, 60],
    [0, null],
    [-1, 60],
    [1440, 1440],
    [0, 0],
    [0, 1441],
    [600, 600],
    [1380, 60],
  ])("overrides reject one-null/invalid/cross-midnight minutes %s–%s", async (start, end) => {
    await withSchema(async (client) => {
      await expect(
        client.query(
          `INSERT INTO ${s}.schedule_overrides (tenant_id, id, schedule_id, date, start_minute, end_minute)
        VALUES ('a', 'bad', 'shared', '2026-02-10', $1, $2)`,
          [start, end],
        ),
      ).rejects.toMatchObject({ code: "23514", table: "schedule_overrides" });
    });
  });

  it("C41/D2: accepts 24:00 ends, whole days and null/null closed-day overrides", async () => {
    await withSchema(async (client) => {
      await client.query(`INSERT INTO ${s}.schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute)
        VALUES ('a', 'late', 'shared', 1, 1380, 1440), ('a', 'whole', 'shared', 7, 0, 1440)`);
      await client.query(`INSERT INTO ${s}.schedule_overrides (tenant_id, id, schedule_id, date, start_minute, end_minute)
        VALUES ('a', 'late', 'shared', '2026-02-10', 1380, 1440),
               ('a', 'whole', 'shared', '2026-02-11', 0, 1440),
               ('a', 'closed', 'shared', '2026-02-12', NULL, NULL)`);
      expect(
        (
          await client.query(
            `SELECT end_minute FROM ${s}.schedule_rules WHERE tenant_id = 'a' ORDER BY id`,
          )
        ).rows,
      ).toEqual([{ end_minute: 1440 }, { end_minute: 1440 }]);
      expect(
        (
          await client.query(
            `SELECT start_minute, end_minute FROM ${s}.schedule_overrides WHERE tenant_id = 'a' AND id = 'closed'`,
          )
        ).rows,
      ).toEqual([{ start_minute: null, end_minute: null }]);
    });
  });
});
