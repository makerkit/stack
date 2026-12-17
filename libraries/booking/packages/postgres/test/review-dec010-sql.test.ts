import { PGlite } from "@electric-sql/pglite";
import { btree_gist } from "@electric-sql/pglite/contrib/btree_gist";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { encodeCommand } from "../src/internal/command-codec.ts";
import type { MigrationClient } from "./helpers/session.ts";
import { installCommandCandidate } from "./helpers/install-command-candidate.ts";

// PGlite boots a full PostgreSQL in WebAssembly per test; slow CI machines need more
// than the default 5 seconds.
vi.setConfig({ testTimeout: 30_000 });

const db = new PGlite({ extensions: { btree_gist } });
const at = "2026-02-01T00:00:00.123Z";
const times = { createdAt: at, updatedAt: at };
const resource = {
  id: "r",
  tenantId: "a",
  kind: "person",
  name: "Host",
  defaultScheduleId: null,
  metadata: {},
  archivedAt: null,
  ...times,
};
const schedule = {
  id: "s",
  tenantId: "a",
  resourceId: null,
  name: "Hours",
  timeZone: "UTC",
  rules: [{ weekday: 1 as const, start: "09:00", end: "10:00" }],
  overrides: [{ date: "2026-02-10", intervals: [] }],
  ...times,
};
const bookingType = {
  id: "bt",
  tenantId: "a",
  name: "Meeting",
  slug: null,
  durationMinutes: 30,
  slotIntervalMinutes: 30,
  bufferBeforeMinutes: 0,
  bufferAfterMinutes: 0,
  minNoticeMinutes: 0,
  bookingWindow: { kind: "rolling" as const, days: 30 },
  assignments: [],
  metadata: {},
  archivedAt: null,
  ...times,
};
const commands = [
  { type: "resource.upsert", tenantId: "a", resource },
  { type: "schedule.upsert", tenantId: "a", schedule },
  { type: "bookingType.upsert", tenantId: "a", bookingType },
] satisfies BookingCommand[];
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };

async function execute(command: BookingCommand): Promise<CommandResult> {
  const result = await db.query<{ result: CommandResult }>(
    "SELECT booking.execute_command($1::jsonb) AS result",
    [encodeCommand(command)],
  );
  return result.rows[0]!.result;
}

beforeAll(async () => {
  // WASM clocks can have only millisecond precision. Supply a microsecond clock
  // in this isolated database so the timestamp regression also fails on PGlite.
  await db.exec(`CREATE OR REPLACE FUNCTION pg_catalog.statement_timestamp()
    RETURNS timestamptz LANGUAGE sql STABLE
    AS $$ SELECT TIMESTAMPTZ '2026-11-16T01:02:03.123456Z' $$`);
  const client: MigrationClient = {
    async query(statement, values) {
      if (values !== undefined) return db.query<Record<string, unknown>>(statement, values);

      const results = await db.exec(statement);
      return { rows: (results.at(-1)?.rows ?? []) as Record<string, unknown>[] };
    },
  };
  await installCommandCandidate(client);
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec("TRUNCATE booking.resources, booking.schedules, booking.booking_types CASCADE");
});

// PGlite covers only sequential constraints and command error mapping; races use real PG.
describe("DEC010 sequential SQL regressions", () => {
  it.each(commands)("$type checks expectedVersion and increments every update", async (command) => {
    expect(await execute({ ...command, expectedVersion: 1 })).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await execute(command)).toEqual(success);
    expect(await execute({ ...command, expectedVersion: 2 })).toEqual({
      ok: false,
      reason: "version_mismatch",
    });
    expect(await execute({ ...command, expectedVersion: 1 })).toEqual(success);
    expect(await execute(command)).toEqual(success);
    const table = {
      "resource.upsert": "resources",
      "schedule.upsert": "schedules",
      "bookingType.upsert": "booking_types",
    }[command.type];
    expect((await db.query(`SELECT version FROM booking.${table}`)).rows).toEqual([{ version: 3 }]);
    for (const expectedVersion of [-1, 1.5, null, "1", 2147483648]) {
      await expect(
        db.query("SELECT booking.execute_command($1::jsonb)", [
          JSON.stringify({ ...command, v: 1, expectedVersion }),
        ]),
      ).rejects.toMatchObject({ code: "22023" });
    }
  });

  it("deletes tenant-local schedule children and returns conflict for either reference", async () => {
    const remove: BookingCommand = { type: "schedule.delete", tenantId: "a", scheduleId: "s" };
    await execute(commands[1]!);
    await execute({
      type: "schedule.upsert",
      tenantId: "b",
      schedule: { ...schedule, tenantId: "b" },
    });
    await execute({
      type: "resource.upsert",
      tenantId: "a",
      resource: { ...resource, defaultScheduleId: "s" },
    });
    expect(await execute(remove)).toEqual({ ok: false, reason: "conflict" });
    await execute(commands[0]!);
    await execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: { ...bookingType, assignments: [{ resourceId: "r", scheduleId: "s" }] },
    });
    expect(await execute(remove)).toEqual({ ok: false, reason: "conflict" });
    for (const table of ["schedules", "schedule_rules", "schedule_overrides"]) {
      expect(
        (await db.query(`SELECT tenant_id FROM booking.${table} ORDER BY tenant_id`)).rows,
      ).toEqual([{ tenant_id: "a" }, { tenant_id: "b" }]);
    }
    await execute(commands[2]!);
    expect(await execute(remove)).toEqual(success);
    expect(await execute(remove)).toEqual({ ok: false, reason: "not_found" });
    for (const table of ["schedules", "schedule_rules", "schedule_overrides"]) {
      expect((await db.query(`SELECT tenant_id FROM booking.${table}`)).rows).toEqual([
        { tenant_id: "b" },
      ]);
    }
  });

  it("sets a default atomically, increments resource version and rejects foreign-only resources", async () => {
    const command: BookingCommand = {
      type: "schedule.upsert",
      tenantId: "a",
      schedule,
      defaultForResourceId: "r",
      resourceUpdatedAt: at,
    };
    await execute({
      type: "resource.upsert",
      tenantId: "b",
      resource: { ...resource, tenantId: "b" },
    });
    expect(await execute(command)).toEqual({ ok: false, reason: "not_found" });
    expect((await db.query("SELECT * FROM booking.schedules")).rows).toEqual([]);
    await execute(commands[0]!);
    expect(await execute(command)).toEqual(success);
    expect(
      (
        await db.query(
          "SELECT tenant_id, default_schedule_id, version FROM booking.resources ORDER BY tenant_id",
        )
      ).rows,
    ).toEqual([
      { tenant_id: "a", default_schedule_id: "s", version: 2 },
      { tenant_id: "b", default_schedule_id: null, version: 1 },
    ]);
    for (const defaultForResourceId of [null, 1, ""]) {
      await expect(
        db.query("SELECT booking.execute_command($1::jsonb)", [
          JSON.stringify({ ...command, v: 1, defaultForResourceId }),
        ]),
      ).rejects.toMatchObject({ code: "22023" });
    }
  });

  it("uses one millisecond command time for idempotency claims and default updates", async () => {
    await execute(commands[0]!);
    await execute(commands[2]!);
    const startsAt = "2026-02-10T09:00:00.000Z";
    const endsAt = "2026-02-10T09:30:00.000Z";
    const command: BookingCommand = {
      type: "booking.create",
      tenantId: "a",
      idempotency: {
        scope: "create",
        key: "k",
        requestHash: "hash",
        expiresAt: "9999-01-01T00:00:00.000Z",
      },
      booking: {
        id: "b",
        tenantId: "a",
        bookingTypeId: "bt",
        status: "confirmed",
        startsAt,
        endsAt,
        allocations: [
          { resourceId: "r", startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
        ],
        attendees: [],
        metadata: {},
        version: 1,
        cancellation: null,
        ...times,
      },
      event: { id: "e", tenantId: "a", bookingId: "b", type: "created", at, payload: {} },
    };
    expect(await execute(command)).toMatchObject({ ok: true, bookingId: "b" });
    const result = await db.query(
      "SELECT created_at = date_trunc('milliseconds', created_at) AS exact FROM booking.idempotency_keys",
    );
    expect(result.rows).toEqual([{ exact: true }]);
    await execute({
      type: "schedule.upsert",
      tenantId: "a",
      schedule,
      defaultForResourceId: "r",
      resourceUpdatedAt: at,
    });
    expect(
      (
        await db.query(
          "SELECT updated_at = date_trunc('milliseconds', updated_at) AS exact FROM booking.resources",
        )
      ).rows,
    ).toEqual([{ exact: true }]);
  });
});
