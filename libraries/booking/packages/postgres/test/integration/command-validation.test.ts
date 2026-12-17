import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { renderMigration } from "../helpers/render-migration.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import {
  installCommandCandidate,
  readCommandCandidate,
} from "../helpers/install-command-candidate.ts";

const schema = "Command_Validation";
const s = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
const timestamps = { createdAt: at, updatedAt: at };
const allocation = {
  resourceId: "r",
  startsAt: at,
  endsAt: end,
  blockedStartsAt: at,
  blockedEndsAt: end,
};
const event = {
  id: "event",
  tenantId: "a",
  bookingId: "booking",
  type: "created",
  at,
  payload: { v: 1 },
} as const;
const create = {
  type: "booking.create",
  tenantId: "a",
  idempotency: null,
  booking: {
    id: "booking",
    tenantId: "a",
    bookingTypeId: "bt",
    status: "confirmed",
    startsAt: at,
    endsAt: end,
    allocations: [allocation],
    attendees: [],
    metadata: {},
    version: 1,
    cancellation: null,
    ...timestamps,
  },
  event,
} satisfies BookingCommand;
const resource = {
  id: "resource",
  tenantId: "a",
  kind: "person",
  name: "Host",
  defaultScheduleId: null,
  metadata: {},
  archivedAt: null,
  ...timestamps,
};
const commands: BookingCommand[] = [
  { type: "schedule.delete", tenantId: "a", scheduleId: "absent" },
  create,
  {
    type: "booking.reschedule",
    tenantId: "a",
    idempotency: null,
    bookingId: "booking",
    expectedVersion: 1,
    startsAt: at,
    endsAt: end,
    allocations: [allocation],
    event,
  },
  {
    type: "booking.setStatus",
    tenantId: "a",
    idempotency: null,
    bookingId: "booking",
    expectedVersion: 1,
    status: "cancelled",
    blocking: false,
    cancellation: { at, reason: null },
    event,
  },
  { type: "resource.upsert", tenantId: "a", resource },
  {
    type: "schedule.upsert",
    tenantId: "a",
    schedule: {
      id: "schedule",
      tenantId: "a",
      resourceId: null,
      name: "Shared",
      timeZone: "UTC",
      rules: [],
      overrides: [],
      ...timestamps,
    },
  },
  {
    type: "schedule.setOverrides",
    updatedAt: "2030-02-01T00:00:00.123Z",
    tenantId: "a",
    scheduleId: "schedule",
    overrides: [],
  },
  {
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
      bookingWindow: { kind: "rolling", days: 30 },
      assignments: [{ resourceId: "r", scheduleId: null }],
      metadata: {},
      archivedAt: null,
      ...timestamps,
    },
  },
  { type: "idempotency.purgeExpired", tenantId: "a", before: at },
];

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      // Caller writes are outside the command scope and must survive command failures.
      await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
        VALUES ('a', 'caller', 'person', 'Caller')`);
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function state(client: Client): Promise<unknown> {
  const counts: Record<string, string> = {};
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
    const result = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${s}.${table}`,
    );
    counts[table] = result.rows[0]!.count;
  }
  return counts;
}

async function rejectsWithoutWrites(client: Client, value: unknown, code = "22023"): Promise<void> {
  const before = await state(client);
  await client.query("SAVEPOINT invalid_command");
  await expect(
    client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [JSON.stringify(value)]),
  ).rejects.toMatchObject({
    code,
    message: code === "22023" ? "command_invalid" : "command_not_implemented",
  });
  await client.query("ROLLBACK TO SAVEPOINT invalid_command");
  await client.query("RELEASE SAVEPOINT invalid_command");
  expect(await state(client)).toEqual(before);
}

// ADR-0015; R3/R5 and I1/I3/I4. Mutation-specific C/N cases belong to later branches.
describe("versioned command validation before writes", () => {
  it("rejects unknown versions/types, invalid JSON, SQL null and missing required fields", async () => {
    await withCandidate(async (client) => {
      for (const invalid of [
        null,
        [],
        1,
        "text",
        {},
        { ...create, v: 2 },
        { ...create, v: "1" },
        { ...create, v: 1, type: "future.command" },
        { ...create, v: 1, tenantId: null },
        { ...create, v: 1, tenantId: "" },
        { v: 1, type: "booking.create", tenantId: "a" },
      ])
        await rejectsWithoutWrites(client, invalid);
      await client.query("SAVEPOINT bad_json");
      await expect(
        client.query(`SELECT ${s}.execute_command($1::jsonb)`, ["{"]),
      ).rejects.toMatchObject({ code: "22P02" });
      await client.query("ROLLBACK TO SAVEPOINT bad_json");
      await client.query("SAVEPOINT null_command");
      await expect(client.query(`SELECT ${s}.execute_command(NULL)`)).rejects.toMatchObject({
        code: "22023",
        message: "command_invalid",
      });
      await client.query("ROLLBACK TO SAVEPOINT null_command");
      expect(
        (await client.query(`SELECT id FROM ${s}.resources WHERE tenant_id = 'a'`)).rows,
      ).toEqual([{ id: "caller" }]);
    });
  });

  // Command branches that have landed in the candidate; each later command story adds its type here.
  const implementedCommands = new Set<string>([
    "bookingType.upsert",
    "schedule.upsert",
    "schedule.delete",
    "schedule.setOverrides",
    "resource.upsert",
    "booking.setStatus",
    "booking.create",
    "booking.reschedule",
    "idempotency.purgeExpired",
  ]);

  it("validates all command shapes, with explicit rejection until their branches land", async () => {
    await withCandidate(async (client) => {
      for (const command of commands) {
        if (!implementedCommands.has(command.type)) {
          await rejectsWithoutWrites(client, JSON.parse(encodeCommand(command)), "0A000");
        }
        const wire: Record<string, unknown> = JSON.parse(encodeCommand(command));
        // Every variant must reject missing required fields before dispatch.
        const field = Object.keys(command).find((key) => key !== "type" && key !== "tenantId")!;
        delete wire[field];
        await rejectsWithoutWrites(client, wire);
      }
    });
  });

  it("rejects malformed limit periods and a limit zone that is not an IANA name", async () => {
    await withCandidate(async (client) => {
      const day = {
        unit: "day",
        startsAt: "2026-02-10T05:00:00.000Z",
        endsAt: "2026-02-11T05:00:00.000Z",
      };
      const zoned = (limitPeriods: unknown, v = 12) => ({ ...create, v, limitPeriods });
      const periods = (...list: unknown[]) =>
        zoned({ timeZone: "America/New_York", periods: list });

      for (const invalid of [
        // Older envelopes cannot carry periods: their databases would count UTC days.
        zoned({ timeZone: "America/New_York", periods: [day] }, 11),
        zoned(null),
        zoned([day]),
        zoned({ periods: [day] }),
        zoned({ timeZone: "", periods: [day] }),
        zoned({ timeZone: "+05:00", periods: [day] }),
        zoned({ timeZone: "x".repeat(65), periods: [day] }),
        zoned({ timeZone: "America/New_York" }),
        zoned({ timeZone: "America/New_York", periods: {} }),
        periods(),
        periods(...Array.from({ length: 513 }, () => day)),
        periods("day"),
        periods({ ...day, unit: "month" }),
        periods({ ...day, unit: 1 }),
        periods({ ...day, startsAt: "2026-02-10" }),
        periods({ ...day, endsAt: null }),
        periods({ ...day, endsAt: "2026-13-11T05:00:00.000Z" }),
        periods({ ...day, endsAt: day.startsAt }),
        // A status command never carries periods.
        {
          v: 12,
          type: "booking.setStatus",
          tenantId: "a",
          idempotency: null,
          bookingId: "booking",
          expectedVersion: 1,
          status: "cancelled",
          blocking: false,
          cancellation: { at, reason: null },
          event: { ...event, type: "cancelled" },
          limitPeriods: { timeZone: "America/New_York", periods: [day] },
        },
      ])
        await rejectsWithoutWrites(client, invalid);

      const bookingType = {
        id: "limited",
        tenantId: "a",
        name: "Limited",
        slug: null,
        durationMinutes: 30,
        slotIntervalMinutes: 30,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 0,
        minNoticeMinutes: 0,
        bookingWindow: { kind: "rolling", days: 30 },
        assignments: [],
        metadata: {},
        archivedAt: null,
        ...timestamps,
      };
      const limited = (bookingLimits: unknown, v = 12) => ({
        v,
        type: "bookingType.upsert",
        tenantId: "a",
        bookingType: { ...bookingType, bookingLimits },
      });
      for (const invalid of [
        limited({ perDay: 1, timeZone: "America/New_York" }, 4),
        limited({ perDay: 1, timeZone: "" }),
        limited({ perDay: 1, timeZone: 5 }),
        limited({ perDay: 1, timeZone: "UTC+2" }),
        limited({ perDay: 1, timeZone: "x".repeat(65) }),
        limited({ timeZone: "America/New_York" }),
      ])
        await rejectsWithoutWrites(client, invalid);
    });
  });

  it("rejects inconsistent tenants, booking/event identities, statuses and versions", async () => {
    await withCandidate(async (client) => {
      for (const booking of [
        { ...create.booking, tenantId: "b" },
        { ...create.booking, id: "" },
        { ...create.booking, id: 1 },
        { ...create.booking, status: "future" },
        { ...create.booking, status: null },
        { ...create.booking, version: 0 },
        { ...create.booking, version: 1.5 },
        { ...create.booking, version: 2147483648 },
        { ...create.booking, createdAt: null },
        { ...create.booking, cancellation: { reason: null } },
      ])
        await rejectsWithoutWrites(client, { ...create, v: 1, booking });
      for (const changed of [
        { tenantId: "b" },
        { bookingId: "other" },
        { bookingId: 1 },
        { id: "" },
        { id: null },
        { at: null },
        { payload: null },
      ]) {
        await rejectsWithoutWrites(client, { ...create, v: 1, event: { ...event, ...changed } });
      }
      const status = commands.find((command) => command.type === "booking.setStatus")!;
      for (const patch of [
        { blocking: true },
        { blocking: "false" },
        { expectedVersion: 0 },
        { expectedVersion: null },
        { expectedVersion: -1 },
        { expectedVersion: 1.2 },
        { bookingId: "" },
        { cancellation: [] },
      ]) {
        await rejectsWithoutWrites(client, { ...status, v: 1, ...patch });
      }
      for (const idempotency of [
        [],
        {},
        { scope: "scope", key: "key", requestHash: "hash", expiresAt: null },
      ]) {
        await rejectsWithoutWrites(client, { ...create, v: 1, idempotency });
      }
      for (const command of [
        { type: "resource.upsert", resource: { ...resource, tenantId: "b" } },
        { type: "schedule.upsert", schedule: { id: "s", tenantId: "b", ...timestamps } },
        { type: "bookingType.upsert", bookingType: { id: "bt", tenantId: "b", ...timestamps } },
      ])
        await rejectsWithoutWrites(client, { v: 1, tenantId: "a", ...command });
    });
  });

  it("I1/I3: rejects invalid booked/buffered ranges, missing bounds and duplicate resources", async () => {
    await withCandidate(async (client) => {
      for (const patch of [
        { endsAt: at },
        { endsAt: "2026-02-10T08:00:00.000Z" },
        { startsAt: null },
        { startsAt: "infinity" },
        { startsAt: "2026-02-30T09:00:00.000Z" },
        { startsAt: "2026-02-10T09:00:00.000001Z" },
        { allocations: [] },
        { allocations: null },
        { allocations: [null] },
        { allocations: [allocation, allocation] },
        ...[
          { resourceId: "" },
          { resourceId: null },
          { startsAt: end },
          { endsAt: at },
          { blockedStartsAt: end },
          { blockedEndsAt: at },
          { blockedStartsAt: null },
          { blockedEndsAt: "yesterday" },
        ].map((change) => ({ allocations: [{ ...allocation, ...change }] })),
      ]) {
        await rejectsWithoutWrites(client, {
          ...create,
          v: 1,
          booking: { ...create.booking, ...patch },
        });
        await rejectsWithoutWrites(client, {
          ...commands.find((command) => command.type === "booking.reschedule"),
          v: 1,
          ...patch,
        });
      }
      const command = commands.find((entry) => entry.type === "bookingType.upsert");
      if (command?.type !== "bookingType.upsert") throw new Error("fixture");
      await rejectsWithoutWrites(client, {
        ...command,
        v: 1,
        bookingType: {
          ...command.bookingType,
          assignments: [{ resourceId: "r" }, { resourceId: "r" }],
        },
      });
    });
  });
});

describe("command exception subtransaction (DEC008/DEC012, R3)", () => {
  it.each(["conflict", "version_mismatch", "idempotency_mismatch", "not_found"])(
    "rolls back earlier command writes before returning %s",
    async (reason) => {
      await withCandidate(async (client) => {
        const source = readCommandCandidate();
        // Substitute only in the test's copy: no caller-accessible failure hook in SQL.
        const branch =
          "-- RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'command_not_implemented'; -- US001f";
        expect(source).toContain(branch);
        await client.query(
          renderMigration(
            source.replace(
              branch,
              `
          INSERT INTO __BOOKING_SCHEMA__.resources (tenant_id, id, kind, name)
            VALUES (tenant, 'command-write', 'person', 'Temporary');
          RAISE EXCEPTION USING ERRCODE = 'PBC01', MESSAGE = '${reason}';
        `,
            ),
            schema,
          ),
        );
        const before = await state(client);
        const result = await client.query<{ result: unknown }>(
          `SELECT ${s}.execute_command($1::jsonb) AS result`,
          [encodeCommand(commands.find((command) => command.type === "resource.upsert")!)],
        );
        expect(result.rows).toEqual([{ result: { ok: false, reason } }]);
        expect(await state(client)).toEqual(before);
        await client.query(
          `UPDATE ${s}.resources SET name = 'Still usable' WHERE tenant_id = 'a' AND id = 'caller'`,
        );
      });
    },
  );
});

it.each([
  { code: "23P01", constraint: "allocations_no_overlap", mapped: true },
  { code: "23P01", constraint: "another_exclusion", mapped: false },
  { code: "PBC01", constraint: "", mapped: false },
])("maps only owned expected failures: $code/$constraint", async ({ code, constraint, mapped }) => {
  await withCandidate(async (client) => {
    const source = readCommandCandidate();
    const branch =
      "-- RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'command_not_implemented'; -- US001f";
    expect(source).toContain(branch);
    await client.query(
      renderMigration(
        source.replace(
          branch,
          `
      INSERT INTO __BOOKING_SCHEMA__.resources (tenant_id, id, kind, name)
        VALUES (tenant, 'command-write', 'person', 'Temporary');
      RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = 'unknown_failure', CONSTRAINT = '${constraint}';
    `,
        ),
        schema,
      ),
    );
    const before = await state(client);
    await client.query("SAVEPOINT unexpected_failure");
    const call = client.query<{ result: unknown }>(
      `SELECT ${s}.execute_command($1::jsonb) AS result`,
      [encodeCommand(commands.find((command) => command.type === "resource.upsert")!)],
    );
    if (mapped) {
      expect((await call).rows).toEqual([{ result: { ok: false, reason: "conflict" } }]);
    } else {
      await expect(call).rejects.toMatchObject({ code, message: "unknown_failure" });
      await client.query("ROLLBACK TO SAVEPOINT unexpected_failure");
    }
    await client.query("RELEASE SAVEPOINT unexpected_failure");
    expect(await state(client)).toEqual(before);
  });
});
