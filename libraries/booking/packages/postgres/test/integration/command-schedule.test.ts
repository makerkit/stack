import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Schedule";
const s = quoteSchemaName(schema);
const createdAt = "2026-02-01T00:00:00.123Z";
const updatedAt = "2026-02-02T12:00:00.456Z";
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };
type UpsertSchedule = Extract<BookingCommand, { type: "schedule.upsert" }>;
type SetOverrides = Extract<BookingCommand, { type: "schedule.setOverrides" }>;

function upsert(): UpsertSchedule {
  return {
    type: "schedule.upsert",
    tenantId: "a",
    schedule: {
      id: 'schedule:"tuple',
      tenantId: "a",
      resourceId: null,
      name: "Shared hours",
      timeZone: "Asia/Kolkata",
      rules: [
        { weekday: 1, start: "09:00", end: "12:00" },
        { weekday: 7, start: "23:00", end: "24:00" },
      ],
      overrides: [
        { date: "2026-02-10", intervals: [] },
        {
          date: "2026-02-11",
          intervals: [
            { start: "08:30", end: "10:00" },
            { start: "22:00", end: "24:00" },
          ],
        },
      ],
      createdAt,
      updatedAt: createdAt,
    },
  };
}

function setOverrides(overrides: SetOverrides["overrides"]): SetOverrides {
  return {
    type: "schedule.setOverrides",
    updatedAt: "2030-02-01T00:00:00.123Z",
    tenantId: "a",
    scheduleId: upsert().schedule.id,
    overrides,
  };
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
         VALUES ('a', 'local', 'person', 'Local', $1, $1),
                ('b', 'foreign-only', 'person', 'Foreign', $1, $1)`,
        [createdAt],
      );
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(client: Client, command: BookingCommand): Promise<CommandResult> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]!.result;
}

async function aggregate(client: Client, tenant = "a") {
  const parents = await client.query(
    `SELECT * FROM ${s}.schedules WHERE tenant_id = $1 ORDER BY id`,
    [tenant],
  );
  const rules = await client.query(
    `SELECT * FROM ${s}.schedule_rules WHERE tenant_id = $1 ORDER BY weekday, start_minute`,
    [tenant],
  );
  const overrides = await client.query(
    `SELECT tenant_id, id, schedule_id, to_char(date, 'YYYY-MM-DD') AS date,
       start_minute, end_minute, mode
     FROM ${s}.schedule_overrides WHERE tenant_id = $1 ORDER BY date, start_minute`,
    [tenant],
  );
  return { parents: parents.rows, rules: rules.rows, overrides: overrides.rows };
}

async function rejectsWithoutWrites(client: Client, command: unknown, code: string): Promise<void> {
  const before = await aggregate(client);
  await client.query("SAVEPOINT invalid_schedule");
  await expect(
    client.query(`SELECT ${s}.execute_command($1::jsonb)`, [JSON.stringify(command)]),
  ).rejects.toMatchObject({ code });
  await client.query("ROLLBACK TO SAVEPOINT invalid_schedule");
  await client.query("RELEASE SAVEPOINT invalid_schedule");
  expect(await aggregate(client)).toEqual(before);
  expect((await client.query("SELECT 1 AS usable")).rows).toEqual([{ usable: 1 }]);
}

// ADR-0015/0017; DEC016–DEC018/DEC020; R3/R5. Original fixtures for C7 and C41/D2.
describe("atomic schedule aggregate replacement", () => {
  it("C7, C41/D2: inserts closed dates, multiple intervals and minute 1440 with tuple identities", async () => {
    await withCandidate(async (client) => {
      const command = upsert();
      const scheduleId = command.schedule.id;
      expect(await execute(client, command)).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents).toEqual([
        {
          tenant_id: "a",
          id: scheduleId,
          resource_id: null,
          version: 1,
          name: "Shared hours",
          time_zone: "Asia/Kolkata",
          created_at: new Date(createdAt),
          updated_at: new Date(createdAt),
        },
      ]);
      expect(stored.rules).toEqual([
        {
          tenant_id: "a",
          id: '["schedule:\\"tuple", "rule", 0]',
          schedule_id: scheduleId,
          weekday: 1,
          start_minute: 540,
          end_minute: 720,
        },
        {
          tenant_id: "a",
          id: '["schedule:\\"tuple", "rule", 1]',
          schedule_id: scheduleId,
          weekday: 7,
          start_minute: 1380,
          end_minute: 1440,
        },
      ]);
      expect(stored.overrides).toEqual([
        {
          tenant_id: "a",
          id: '["schedule:\\"tuple", "override", "2026-02-10", 0]',
          schedule_id: scheduleId,
          date: "2026-02-10",
          start_minute: null,
          end_minute: null,
          mode: "replace",
        },
        {
          tenant_id: "a",
          id: '["schedule:\\"tuple", "override", "2026-02-11", 0]',
          schedule_id: scheduleId,
          date: "2026-02-11",
          start_minute: 510,
          end_minute: 600,
          mode: "replace",
        },
        {
          tenant_id: "a",
          id: '["schedule:\\"tuple", "override", "2026-02-11", 1]',
          schedule_id: scheduleId,
          date: "2026-02-11",
          start_minute: 1320,
          end_minute: 1440,
          mode: "replace",
        },
      ]);
      expect(await execute(client, command)).toEqual(success);
      expect(await aggregate(client)).toEqual({
        ...stored,
        parents: stored.parents.map((parent) => ({
          ...parent,
          version: 2,
          updated_at: new Date(Date.parse(createdAt) + 1),
        })),
      });
    });
  });

  it("replaces parent fields and all children, preserves created_at and supports empty aggregates", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, upsert())).toEqual(success);
      const command = upsert();
      command.schedule = {
        ...command.schedule,
        resourceId: "local",
        name: "Personal hours",
        timeZone: "UTC",
        createdAt: updatedAt,
        updatedAt,
        rules: [{ weekday: 2, start: "00:00", end: "24:00" }],
        overrides: [{ date: "2026-02-12", intervals: [] }],
      };
      expect(await execute(client, command)).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents).toEqual([
        expect.objectContaining({
          resource_id: "local",
          name: "Personal hours",
          time_zone: "UTC",
          created_at: new Date(createdAt),
          updated_at: new Date(updatedAt),
        }),
      ]);
      expect(stored.rules).toEqual([
        expect.objectContaining({ weekday: 2, start_minute: 0, end_minute: 1440 }),
      ]);
      expect(stored.overrides).toEqual([
        expect.objectContaining({ date: "2026-02-12", start_minute: null, end_minute: null }),
      ]);

      command.schedule.resourceId = null;
      command.schedule.rules = [];
      command.schedule.overrides = [];
      expect(await execute(client, command)).toEqual(success);
      expect(await aggregate(client)).toEqual({
        parents: [expect.objectContaining({ resource_id: null, created_at: new Date(createdAt) })],
        rules: [],
        overrides: [],
      });
    });
  });

  it("setOverrides merges submitted dates and retains dates on empty input", async () => {
    await withCandidate(async (client) => {
      await execute(client, upsert());
      const before = await aggregate(client);
      expect(
        await execute(
          client,
          setOverrides([
            { date: "2026-03-01", intervals: [] },
            { date: "2026-03-02", intervals: [{ start: "00:00", end: "24:00" }] },
          ]),
        ),
      ).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents).toEqual([
        expect.objectContaining({ version: 2, created_at: before.parents[0].created_at }),
      ]);
      expect(stored.rules).toEqual(before.rules);
      expect(stored.overrides).toEqual([
        ...before.overrides,
        expect.objectContaining({ date: "2026-03-01", start_minute: null, end_minute: null }),
        expect.objectContaining({ date: "2026-03-02", start_minute: 0, end_minute: 1440 }),
      ]);
      expect(await execute(client, setOverrides([]))).toEqual(success);
      const afterEmpty = await aggregate(client);
      expect(afterEmpty.rules).toEqual(before.rules);
      expect(afterEmpty.overrides).toEqual(stored.overrides);
      expect(afterEmpty.parents).toEqual([expect.objectContaining({ version: 3 })]);
    });
  });

  it("R5: isolates colliding tenant IDs and returns not_found for missing tenant-local schedules", async () => {
    await withCandidate(async (client) => {
      const foreign = upsert();
      foreign.tenantId = "b";
      foreign.schedule = { ...foreign.schedule, tenantId: "b" };
      expect(await execute(client, foreign)).toEqual(success);
      const beforeForeign = await aggregate(client, "b");
      expect(await execute(client, setOverrides([]))).toEqual({ ok: false, reason: "not_found" });
      expect(await execute(client, { ...setOverrides([]), scheduleId: "absent" })).toEqual({
        ok: false,
        reason: "not_found",
      });
      expect(await aggregate(client)).toEqual({ parents: [], rules: [], overrides: [] });
      expect(await execute(client, upsert())).toEqual(success);
      expect(await execute(client, setOverrides([]))).toEqual(success);
      expect(await aggregate(client, "b")).toEqual(beforeForeign);
    });
  });

  it.each(["missing", "foreign-only"])(
    "R3/R5: rejects %s resource references on insert and update",
    async (resourceId) => {
      await withCandidate(async (client) => {
        const command = upsert();
        command.schedule.resourceId = resourceId;
        await rejectsWithoutWrites(client, { ...command, v: 1 }, "23503");
        await execute(client, upsert());
        command.schedule.name = "Must roll back";
        await rejectsWithoutWrites(client, { ...command, v: 1 }, "23503");
      });
    },
  );

  it("R3: late invalid child insertion restores parent, rules and overrides", async () => {
    await withCandidate(async (client) => {
      const command = upsert();
      command.schedule.name = "Must roll back";
      command.schedule.updatedAt = updatedAt;
      command.schedule.overrides.push({
        date: "2026-02-12",
        intervals: [{ start: "12:00", end: "13:00" }],
      });
      // These test-only constraints fail during child INSERT, after parent writes
      // and child deletion, so rollback must restore the entire aggregate.
      await client.query(`ALTER TABLE ${s}.schedule_overrides
        ADD CONSTRAINT test_late_override CHECK (date <> DATE '2026-02-12')`);
      await client.query(`ALTER TABLE ${s}.schedule_rules
        ADD CONSTRAINT test_late_rule CHECK (weekday <> 2)`);

      await rejectsWithoutWrites(client, { ...command, v: 1 }, "23514");
      await execute(client, upsert());
      await rejectsWithoutWrites(client, { ...command, v: 1 }, "23514");
      await rejectsWithoutWrites(
        client,
        { ...setOverrides(command.schedule.overrides), v: 1 },
        "23514",
      );
      command.schedule.overrides = upsert().schedule.overrides;
      command.schedule.rules.push({ weekday: 2, start: "12:00", end: "13:00" });
      await rejectsWithoutWrites(client, { ...command, v: 1 }, "23514");
    });
  });

  it("rejects malformed parent and child shapes without changing the aggregate", async () => {
    await withCandidate(async (client) => {
      await execute(client, upsert());
      const invalidParents = [
        { resourceId: 1 },
        { name: null },
        { timeZone: null },
        { rules: null },
        { overrides: {} },
        { rules: [null] },
        { rules: [{ weekday: 0, start: "09:00", end: "10:00" }] },
        { rules: [{ weekday: 1, start: "24:00", end: "24:00" }] },
      ];
      for (const patch of invalidParents) {
        await rejectsWithoutWrites(
          client,
          { ...upsert(), v: 1, schedule: { ...upsert().schedule, ...patch } },
          "22023",
        );
      }
      for (const field of ["resourceId", "name", "timeZone", "rules", "overrides"]) {
        const schedule: Record<string, unknown> = { ...upsert().schedule };
        delete schedule[field];
        await rejectsWithoutWrites(client, { ...upsert(), v: 1, schedule }, "22023");
      }
      for (const overrides of [
        [null],
        [{ date: "2026-02-30", intervals: [] }],
        [{ date: "2026-2-01", intervals: [] }],
        [{ date: "infinity", intervals: [] }],
        [{ date: "2026-02-10", intervals: null }],
        [{ date: "2026-02-10", intervals: [null] }],
        [{ date: "2026-02-10", intervals: [{ start: "09:00", end: "24:01" }] }],
        [{ date: "2026-02-10", intervals: [{ start: "9:00", end: "10:00" }] }],
      ]) {
        await rejectsWithoutWrites(client, { ...setOverrides([]), v: 1, overrides }, "22023");
        await rejectsWithoutWrites(
          client,
          { ...upsert(), v: 1, schedule: { ...upsert().schedule, overrides } },
          "22023",
        );
      }
    });
  });
});
