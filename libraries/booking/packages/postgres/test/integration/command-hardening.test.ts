import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { parseTimeZone } from "@makerkit/booking/adapter";
import { createBookingReads } from "../../src/internal/reads/bookings.ts";
import { createScheduleReads } from "../../src/internal/reads/schedules.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { renderMigration } from "../helpers/render-migration.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import {
  installCommandCandidate,
  readCommandCandidate,
} from "../helpers/install-command-candidate.ts";

const schema = "Command_Hardening";
const s = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
const timestamps = { createdAt: at, updatedAt: at };

function create() {
  return {
    v: 1,
    type: "booking.create",
    tenantId: "a",
    idempotency: null as null | Record<string, string>,
    booking: {
      id: "booking",
      tenantId: "a",
      bookingTypeId: "bt",
      status: "confirmed",
      startsAt: at,
      endsAt: end,
      version: 1,
      cancellation: null,
      metadata: {},
      ...timestamps,
      allocations: [
        { resourceId: "r", startsAt: at, endsAt: end, blockedStartsAt: at, blockedEndsAt: end },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: "UTC",
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
    },
    event: { id: "event", tenantId: "a", bookingId: "booking", type: "created", at, payload: {} },
  };
}

function schedule() {
  return {
    v: 1,
    type: "schedule.upsert",
    tenantId: "a",
    schedule: {
      id: "schedule",
      tenantId: "a",
      resourceId: null,
      name: "Hours",
      timeZone: "UTC",
      rules: [] as { weekday: number; start: string; end: string }[],
      overrides: [] as { date: string; intervals: { start: string; end: string }[] }[],
      ...timestamps,
    },
  };
}

function bookingType(days: number) {
  return {
    v: 1,
    type: "bookingType.upsert",
    tenantId: "a",
    bookingType: {
      id: "bt",
      tenantId: "a",
      name: "Visit",
      slug: null,
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days },
      assignments: [],
      metadata: {},
      archivedAt: null,
      ...timestamps,
    },
  };
}

async function execute(client: Client, command: unknown) {
  const response = await client.query<{ result: unknown }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [JSON.stringify(command)],
  );

  return response.rows[0]!.result;
}

async function snapshot(client: Client) {
  const state: Record<string, unknown> = {};

  for (const table of [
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
  ]) {
    const response = await client.query(
      `SELECT to_jsonb(row) AS row FROM ${s}.${table} row ORDER BY to_jsonb(row)::text`,
    );
    state[table] = response.rows;
  }

  return state;
}

async function rejectsWithoutWrites(client: Client, command: unknown) {
  const before = await snapshot(client);
  await client.query("SAVEPOINT invalid_command");

  await expect(execute(client, command)).rejects.toMatchObject({
    code: "22023",
    message: "command_invalid",
  });

  await client.query("ROLLBACK TO SAVEPOINT invalid_command");
  await client.query("RELEASE SAVEPOINT invalid_command");
  expect(await snapshot(client)).toEqual(before);
}

async function withCandidate(run: (client: Client) => Promise<void>) {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");

    try {
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id, id, kind, name) VALUES ('a', 'r', 'person', 'Host')`,
      );
      await client.query(
        `INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes) VALUES ('a', 'bt', 'Visit', 30)`,
      );
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

// ADR-0015; I1/I3/I4 and R3. Original protocol fixtures.
describe("command review hardening", () => {
  it.each(["+05:30", "UTC+01:00", "GMT+5"])(
    "PC1: SQL syntactically rejects offset schedule and attendee time zone %s",
    async (timeZone) => {
      await withCandidate(async (client) => {
        const command = create();
        command.booking.attendees[0]!.timeZone = timeZone;
        await rejectsWithoutWrites(client, command);

        const hours = schedule();
        hours.schedule.timeZone = timeZone;
        await rejectsWithoutWrites(client, hours);
      });
    },
  );

  it.each([
    "UTC",
    "Asia/Kathmandu",
    "Australia/Lord_Howe",
    "Etc/GMT+5",
    "US/Eastern",
    "EST",
    "asia/kolkata",
    "GMT+0",
    "GMT-0",
  ])("PC1: preserves readable IANA time zone %s", async (timeZone) => {
    await withCandidate(async (client) => {
      const command = create();
      command.booking.attendees[0]!.timeZone = timeZone;
      expect(await execute(client, command)).toMatchObject({ ok: true });

      const hours = schedule();
      hours.schedule.timeZone = timeZone;
      expect(await execute(client, hours)).toMatchObject({ ok: true });

      const executor: SqlExecutor = {
        async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
          const result = await client.query(sql, params);
          return { rows: result.rows as R[] };
        },
      };
      const booking = await createBookingReads(executor, schema).get({
        tenantId: "a",
        id: "booking",
      });
      const stored = await createScheduleReads(executor, schema).get({
        tenantId: "a",
        id: "schedule",
      });
      expect(booking?.attendees[0]?.timeZone).toBe(parseTimeZone(timeZone));
      expect(stored?.timeZone).toBe(parseTimeZone(timeZone));
    });
  });

  it("PC1: direct SQL leaves semantic zone validation to codec/services", async () => {
    await withCandidate(async (client) => {
      const command = create();
      command.booking.attendees[0]!.timeZone = "Not/AZone";
      expect(await execute(client, command)).toMatchObject({ ok: true });

      const hours = schedule();
      hours.schedule.timeZone = "Not/AZone";
      expect(await execute(client, hours)).toMatchObject({ ok: true });
    });
  });

  const invalidInstants = [
    ["PC1", "9999-12-31T23:00:00-15:59"],
    ["PC1", "0001-01-01T00:00:00+15:59"],
    ["PC2", "2026-02-10T09:00:00+99:00"],
    ["PC2", "2026-02-10T09:00:00+16:00"],
    ["PC2", "2026-02-10T09:00:00+15:60"],
    ["PC6", "2026-02-10T24:00:00Z"],
    ["PC6", "2026-02-10T23:59:60Z"],
  ];

  it.each(invalidInstants)(
    "%s: rejects malformed or out-of-range instant %s in both loops",
    async (_finding, instant) => {
      await withCandidate(async (client) => {
        // Event time exercises the envelope loop without an unrelated range constraint.
        const command = create();
        command.event.at = instant!;
        await rejectsWithoutWrites(client, command);

        // A widened blocked bound exercises the independent allocation loop.
        command.event.at = at;
        command.booking.allocations[0]!.blockedStartsAt = instant!;
        await rejectsWithoutWrites(client, command);
      });
    },
  );

  it.each(["09:00", "08:00"])(
    "PC5: rejects schedule end %s at or before start",
    async (endTime) => {
      await withCandidate(async (client) => {
        const command = schedule();
        command.schedule.rules = [{ weekday: 1, start: "09:00", end: endTime }];
        await rejectsWithoutWrites(client, command);
      });
    },
  );

  it("PC5: rejects override interval end at or before start", async () => {
    await withCandidate(async (client) => {
      const command = schedule();
      expect(await execute(client, command)).toMatchObject({ ok: true });

      for (const endTime of ["09:00", "08:00"]) {
        command.schedule.overrides = [
          { date: "2026-02-10", intervals: [{ start: "09:00", end: endTime }] },
        ];
        await rejectsWithoutWrites(client, command);
        await rejectsWithoutWrites(client, {
          v: 1,
          type: "schedule.setOverrides",
          updatedAt: "2030-02-01T00:00:00.123Z",
          tenantId: "a",
          scheduleId: "schedule",
          overrides: command.schedule.overrides,
        });
      }
    });
  });

  it.each([false, true])(
    "PC5: rejects duplicate override dates (closed first: %s) in both commands",
    async (closed) => {
      await withCandidate(async (client) => {
        const command = schedule();
        expect(await execute(client, command)).toMatchObject({ ok: true });
        command.schedule.overrides = [
          { date: "2026-02-10", intervals: closed ? [] : [{ start: "09:00", end: "10:00" }] },
          { date: "2026-02-10", intervals: [{ start: "11:00", end: "12:00" }] },
        ];
        await rejectsWithoutWrites(client, command);
        await rejectsWithoutWrites(client, {
          v: 1,
          type: "schedule.setOverrides",
          updatedAt: "2030-02-01T00:00:00.123Z",
          tenantId: "a",
          scheduleId: "schedule",
          overrides: command.schedule.overrides,
        });
      });
    },
  );

  it("PC5: rejects idempotency keys longer than 255 characters", async () => {
    await withCandidate(async (client) => {
      const command = create();
      command.idempotency = {
        scope: "s",
        key: "k".repeat(256),
        requestHash: "h",
        expiresAt: "9999-01-01T00:00:00Z",
      };
      await rejectsWithoutWrites(client, command);
      command.idempotency.key = "雪".repeat(255);
      expect(await execute(client, command)).toMatchObject({ ok: true });
    });
  });

  it.each(["booking.reschedule", "booking.setStatus"])(
    "PC5: rejects %s version overflow without writes",
    async (type) => {
      await withCandidate(async (client) => {
        const command = create();
        command.booking.version = 2147483647;
        expect(await execute(client, command)).toMatchObject({ ok: true });
        await rejectsWithoutWrites(client, {
          v: 1,
          type,
          tenantId: "a",
          bookingId: "booking",
          expectedVersion: 2147483647,
          idempotency: null,
          startsAt: at,
          endsAt: end,
          allocations: command.booking.allocations,
          status: "cancelled",
          blocking: false,
          cancellation: null,
          event: { ...command.event, id: "update" },
        });
      });
    },
  );

  it("PC7: rejects idempotency expiry before or equal to command time", async () => {
    await withCandidate(async (client) => {
      // Freeze only the test copy's clock so equality is exact at millisecond precision.
      const source = readCommandCandidate();
      const clock =
        "command_time timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.statement_timestamp());";
      expect(source).toContain(clock);
      await client.query(
        renderMigration(
          source.replace(clock, `command_time timestamptz := TIMESTAMPTZ '${at}';`),
          schema,
        ),
      );

      // A past expiry means the app clock lags the database (review round 3, DEC013(5)):
      // a named result the codec turns into VALIDATION_FAILED idempotency_clock_skew.
      for (const expiresAt of ["2026-02-10T08:59:59.999Z", at]) {
        const command = create();
        command.idempotency = { scope: "s", key: "k", requestHash: "h", expiresAt };
        expect(await execute(client, command)).toEqual({
          ok: false,
          reason: "idempotency_clock_skew",
        });
        const claims = await client.query(`SELECT count(*)::int AS n FROM ${s}.idempotency_keys`);
        expect(claims.rows[0]).toEqual({ n: 0 });
      }

      const command = create();
      command.idempotency = {
        scope: "s",
        key: "k",
        requestHash: "h",
        expiresAt: "2026-02-10T09:00:00.001Z",
      };
      expect(await execute(client, command)).toMatchObject({ ok: true });
    });
  });

  it("PC8/AV1: caps rolling booking windows at 3,660 days (DEC013(4))", async () => {
    await withCandidate(async (client) => {
      await rejectsWithoutWrites(client, bookingType(3_661));
      await rejectsWithoutWrites(client, bookingType(Number.MAX_SAFE_INTEGER));
      expect(await execute(client, bookingType(3_660))).toMatchObject({ ok: true });
    });
  });
});
