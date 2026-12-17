import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import type { BookingCommand } from "@makerkit/booking/adapter";
import pg from "pg";
import type { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createResourceReads } from "../../src/internal/reads/resources.ts";
import { executeRaceCommand, runCommandRace } from "../helpers/command-race.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "review_dec010";
const at = "2026-02-01T00:00:00.123Z";
const timestamps = { createdAt: at, updatedAt: at };
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };
const resource = {
  id: "r",
  tenantId: "a",
  kind: "person",
  name: "Host",
  defaultScheduleId: null,
  metadata: {},
  archivedAt: null,
  ...timestamps,
};
const schedule = {
  id: "s",
  tenantId: "a",
  resourceId: null,
  name: "Hours",
  timeZone: "UTC",
  rules: [{ weekday: 1 as const, start: "09:00", end: "10:00" }],
  overrides: [{ date: "2026-02-10", intervals: [] }],
  ...timestamps,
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
  ...timestamps,
};
const upserts = [
  { type: "resource.upsert", tenantId: "a", resource },
  { type: "schedule.upsert", tenantId: "a", schedule },
  { type: "bookingType.upsert", tenantId: "a", bookingType },
] satisfies BookingCommand[];

async function fixture(run: (pool: Pool) => Promise<void>) {
  const pool = new pg.Pool({ connectionString: await getWorkerDatabaseUrl(inject), max: 4 });
  try {
    const installer = await pool.connect();
    try {
      await installCommandCandidate(installer, schema);
    } finally {
      installer.release();
    }
    await run(pool);
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool.end();
  }
}

// ADR-0020, DEC010: original adapter-contract regressions.
describe("DEC010 command and read regressions", () => {
  it.each(upserts)(
    "$type locks and checks versions, including missing entities",
    async (command) => {
      await fixture(async (pool) => {
        const execute = (value: BookingCommand) => executeRaceCommand(pool, schema, value);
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
        expect(await execute({ ...command, expectedVersion: 2 })).toEqual(success);
        const table = {
          "resource.upsert": "resources",
          "schedule.upsert": "schedules",
          "bookingType.upsert": "booking_types",
        }[command.type];
        expect((await pool.query(`SELECT version FROM ${schema}.${table}`)).rows).toEqual([
          { version: 3 },
        ]);
        for (const invalid of [-1, 1.5, null, "1", 2147483648]) {
          await expect(
            pool.query(`SELECT ${schema}.execute_command($1::jsonb)`, [
              JSON.stringify({ ...command, v: 1, expectedVersion: invalid }),
            ]),
          ).rejects.toMatchObject({ code: "22023" });
        }
      });
    },
  );

  it.each(upserts)(
    "$type allows one winner for concurrent identical expectedVersion",
    async (command) => {
      await fixture(async (pool) => {
        await executeRaceCommand(pool, schema, command);
        const rounds = process.env.CI ? 200 : 1;
        for (let version = 1; version <= rounds; version++) {
          const update = { ...command, expectedVersion: version };
          const outcomes = await runCommandRace(pool, schema, [update, update]);
          expect(outcomes.filter((outcome) => outcome.result?.ok)).toHaveLength(1);
          expect(outcomes.filter((outcome) => outcome.result?.ok === false)).toEqual([
            { result: { ok: false, reason: "version_mismatch" }, error: null },
          ]);
        }
      });
    },
  );

  it("schedule.delete cascades children, isolates tenants, and maps referenced schedules to conflict", async () => {
    await fixture(async (pool) => {
      const execute = (command: BookingCommand) => executeRaceCommand(pool, schema, command);
      const remove: BookingCommand = { type: "schedule.delete", tenantId: "a", scheduleId: "s" };
      await execute(upserts[1]!);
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
      expect(
        (await pool.query(`SELECT * FROM ${schema}.schedule_rules WHERE tenant_id = 'a'`)).rows,
      ).toHaveLength(1);
      await execute(upserts[0]!);
      await execute({
        type: "bookingType.upsert",
        tenantId: "a",
        bookingType: { ...bookingType, assignments: [{ resourceId: "r", scheduleId: "s" }] },
      });
      expect(await execute(remove)).toEqual({ ok: false, reason: "conflict" });
      await execute(upserts[2]!);
      expect(await execute(remove)).toEqual(success);
      expect(await execute(remove)).toEqual({ ok: false, reason: "not_found" });
      for (const table of ["schedules", "schedule_rules", "schedule_overrides"]) {
        expect((await pool.query(`SELECT tenant_id FROM ${schema}.${table}`)).rows).toEqual([
          { tenant_id: "b" },
        ]);
      }
    });
  });

  it("schedule.upsert sets the resource default and bumps its version atomically", async () => {
    await fixture(async (pool) => {
      const execute = (command: BookingCommand) => executeRaceCommand(pool, schema, command);
      await execute({
        type: "resource.upsert",
        tenantId: "b",
        resource: { ...resource, tenantId: "b" },
      });
      const command: BookingCommand = {
        type: "schedule.upsert",
        tenantId: "a",
        schedule,
        defaultForResourceId: "r",
        resourceUpdatedAt: at,
      };
      expect(await execute(command)).toEqual({ ok: false, reason: "not_found" });
      expect((await pool.query(`SELECT * FROM ${schema}.schedules`)).rows).toEqual([]);
      await execute(upserts[0]!);
      expect(await execute(command)).toEqual(success);
      expect(
        (
          await pool.query(
            `SELECT tenant_id, default_schedule_id, version FROM ${schema}.resources ORDER BY tenant_id`,
          )
        ).rows,
      ).toEqual([
        { tenant_id: "a", default_schedule_id: "s", version: 2 },
        { tenant_id: "b", default_schedule_id: null, version: 1 },
      ]);
    });
  });

  it("reads join a command transaction and expose its version before commit", async () => {
    await fixture(async (pool) => {
      const client = await pool.connect();
      const transaction: SqlExecutor = {
        async query<R>(sql: string, params: unknown[]) {
          const result = await client.query(sql, params);
          return { rows: result.rows as R[] };
        },
      };
      const reads = createResourceReads(pool, schema);
      await client.query("BEGIN");
      try {
        await executeRaceCommand(client, schema, upserts[0]!);
        expect(await reads.get({ tenantId: "a", id: "r" }, { transaction })).toMatchObject({
          id: "r",
          version: 1,
        });
        expect(await reads.get({ tenantId: "a", id: "r" })).toBeNull();
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    });
  });
});
