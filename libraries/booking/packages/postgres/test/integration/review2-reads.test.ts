import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { createBookingReads } from "../../src/internal/reads/bookings.ts";
import { createScheduleReads } from "../../src/internal/reads/schedules.ts";
import { createBookingTypeReads } from "../../src/internal/reads/booking-types.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "review2_read_snapshot";
const at = "2030-01-01T00:00:00.000Z";

function slot(version: number) {
  const hour = version % 2 === 1 ? "10" : "12";
  const startsAt = `2030-02-01T${hour}:00:00.000Z`;
  const endsAt = `2030-02-01T${hour}:30:00.000Z`;

  return {
    startsAt,
    endsAt,
    allocations: [
      { resourceId: "r", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
    ],
  };
}

async function execute(writer: Client, command: BookingCommand): Promise<void> {
  const result = await writer.query<{ result: CommandResult }>(
    `SELECT ${schema}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  expect(result.rows[0]?.result.ok).toBe(true);
}

async function fixture(run: (writer: Client, reader: Client) => Promise<void>) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (writer) => {
    await installCommandCandidate(writer, schema);
    try {
      await writer.query(`
        INSERT INTO ${schema}.resources (tenant_id, id, kind, name)
        VALUES ('t', 'r', 'person', 'Host');
        INSERT INTO ${schema}.booking_types (tenant_id, id, name, duration_minutes)
        VALUES ('t', 'bt', 'Visit', 30);
        INSERT INTO ${schema}.bookings
          (tenant_id, id, booking_type_id, status, starts_at, ends_at)
        VALUES ('t', 'b', 'bt', 'confirmed', '2030-02-01T10:00Z', '2030-02-01T10:30Z');
        INSERT INTO ${schema}.allocations
          (tenant_id, id, booking_id, resource_id, starts_at, ends_at, blocked_starts_at, blocked_ends_at, blocking)
        VALUES ('t', 'a', 'b', 'r', '2030-02-01T10:00Z', '2030-02-01T10:30Z', '2030-02-01T10:00Z', '2030-02-01T10:30Z', true);
        INSERT INTO ${schema}.schedules (tenant_id, id, name, time_zone)
        VALUES ('t', 's', 'Hours', 'UTC');
        INSERT INTO ${schema}.schedule_rules (tenant_id, id, schedule_id, weekday, start_minute, end_minute)
        VALUES ('t', 'rule', 's', 1, 600, 660);
        INSERT INTO ${schema}.schedule_overrides (tenant_id, id, schedule_id, date, start_minute, end_minute)
        VALUES ('t', 'override', 's', '2030-02-01', 600, 660);
        INSERT INTO ${schema}.booking_type_assignments (tenant_id, booking_type_id, resource_id, schedule_id)
        VALUES ('t', 'bt', 'r', 's');
      `);
      await withClient(url, async (reader) => run(writer, reader));
    } finally {
      await writer.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
}

function interleavedExecutor(
  reader: Client,
  table: string,
  write: () => Promise<void>,
): SqlExecutor {
  return {
    async query<R>(statement: string, params: unknown[]) {
      const result = await reader.query(statement, params);

      // A separate session commits after the root snapshot but before the read
      // resolves. This barrier deterministically exposes multi-statement hydration.
      if (statement.includes(`from "${schema}"."${table}"`)) await write();

      return { rows: result.rows as R[] };
    },
  };
}

async function replaceSchedule(writer: Client, version: number): Promise<void> {
  const minute = version % 2 === 1 ? 600 : 720;
  await writer.query("BEGIN");
  try {
    await writer.query(
      `UPDATE ${schema}.schedules
       SET version = version + 1
       WHERE tenant_id = 't' AND id = 's'`,
    );
    await writer.query(
      `UPDATE ${schema}.schedule_rules
       SET start_minute = $1, end_minute = $2
       WHERE tenant_id = 't' AND schedule_id = 's'`,
      [minute, minute + 60],
    );
    await writer.query(
      `DELETE FROM ${schema}.schedule_overrides
       WHERE tenant_id = 't' AND schedule_id = 's' AND date = '2030-02-01'`,
    );
    await writer.query(
      `INSERT INTO ${schema}.schedule_overrides (tenant_id, id, schedule_id, date, start_minute, end_minute)
       VALUES ('t', 'override', 's', '2030-02-01', $1, $2)`,
      [minute, minute + 60],
    );
    await writer.query("COMMIT");
  } catch (error) {
    await writer.query("ROLLBACK");
    throw error;
  }
}

async function replaceAssignments(writer: Client, version: number): Promise<void> {
  await writer.query("BEGIN");
  try {
    await writer.query(
      `UPDATE ${schema}.booking_types
       SET version = version + 1
       WHERE tenant_id = 't' AND id = 'bt'`,
    );
    await writer.query(
      `UPDATE ${schema}.booking_type_assignments
       SET schedule_id = $1
       WHERE tenant_id = 't' AND booking_type_id = 'bt'`,
      [version % 2 === 1 ? "s" : null],
    );
    await writer.query("COMMIT");
  } catch (error) {
    await writer.query("ROLLBACK");
    throw error;
  }
}

describe("CC1 aggregate snapshot isolation on real PostgreSQL (ADR-0016, R5/R6)", () => {
  it("never tears booking get/list allocations across concurrent reschedules", async () => {
    await fixture(async (writer, reader) => {
      let version = 1;
      const executor = interleavedExecutor(reader, "bookings", async () => {
        const next = slot(version + 1);
        await execute(writer, {
          type: "booking.reschedule",
          tenantId: "t",
          bookingId: "b",
          expectedVersion: version,
          idempotency: null,
          ...next,
          event: {
            id: `event-${version}`,
            tenantId: "t",
            bookingId: "b",
            type: "rescheduled",
            at,
            payload: {},
          },
        });
        version++;
      });
      const reads = createBookingReads(executor, schema);
      for (let index = 0; index < 200; index++) {
        const booking =
          index % 2 === 0
            ? await reads.get({ tenantId: "t", id: "b" })
            : (await reads.list({ tenantId: "t", limit: 1 })).items[0];
        expect(booking).toMatchObject({ version: version - 1, ...slot(version - 1) });
      }
    });
  });

  it("never tears schedule get/list rules and overrides across concurrent replacement", async () => {
    await fixture(async (writer, reader) => {
      let version = 1;
      const executor = interleavedExecutor(reader, "schedules", async () => {
        await replaceSchedule(writer, version + 1);
        version++;
      });
      const reads = createScheduleReads(executor, schema);
      for (let index = 0; index < 200; index++) {
        const schedule =
          index % 2 === 0
            ? await reads.get({ tenantId: "t", id: "s" })
            : (await reads.list({ tenantId: "t", limit: 1 })).items[0];
        const start = (version - 1) % 2 === 1 ? "10:00" : "12:00";
        const end = (version - 1) % 2 === 1 ? "11:00" : "13:00";
        expect(schedule).toMatchObject({
          version: version - 1,
          rules: [{ start, end }],
          overrides: [{ intervals: [{ start, end }] }],
        });
      }
    });
  });

  it("never tears booking-type get/list assignments across concurrent replacement", async () => {
    await fixture(async (writer, reader) => {
      let version = 1;
      const executor = interleavedExecutor(reader, "booking_types", async () => {
        await replaceAssignments(writer, version + 1);
        version++;
      });
      const reads = createBookingTypeReads(executor, schema);
      for (let index = 0; index < 20; index++) {
        const type =
          index % 2 === 0
            ? await reads.get({ tenantId: "t", id: "bt" })
            : (await reads.list({ tenantId: "t", limit: 1 })).items[0];
        expect(type).toMatchObject({
          version: version - 1,
          assignments: [{ resourceId: "r", scheduleId: (version - 1) % 2 === 1 ? "s" : null }],
        });
      }
    });
  });
});
