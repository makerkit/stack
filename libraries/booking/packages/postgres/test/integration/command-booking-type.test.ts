import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Booking_Type";
const s = quoteSchemaName(schema);
const createdAt = "2026-02-01T00:00:00.123Z";
const updatedAt = "2026-02-02T12:00:00.456Z";
const success = { ok: true, replayed: false, bookingId: null, affected: 1 };
type UpsertBookingType = Extract<BookingCommand, { type: "bookingType.upsert" }>;

function upsert(): UpsertBookingType {
  return {
    type: "bookingType.upsert",
    tenantId: "a",
    bookingType: {
      id: "consultation",
      tenantId: "a",
      name: "Consultation",
      slug: "consultation",
      durationMinutes: 30,
      slotIntervalMinutes: 15,
      bufferBeforeMinutes: 5,
      bufferAfterMinutes: 10,
      minNoticeMinutes: 60,
      bookingWindow: { kind: "rolling", days: 90 },
      assignments: [
        { resourceId: "alpha", scheduleId: "shared" },
        { resourceId: "beta", scheduleId: null },
      ],
      metadata: { nested: { enabled: true }, labels: ["consultation"] },
      archivedAt: null,
      createdAt,
      updatedAt: createdAt,
    },
  };
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
         VALUES ('a', 'alpha', 'person', 'Alpha', $1, $1),
                ('a', 'beta', 'person', 'Beta', $1, $1),
                ('b', 'alpha', 'person', 'Foreign alpha', $1, $1),
                ('b', 'beta', 'person', 'Foreign beta', $1, $1),
                ('b', 'foreign-only', 'person', 'Foreign', $1, $1)`,
        [createdAt],
      );
      await client.query(
        `INSERT INTO ${s}.schedules (tenant_id, id, name, time_zone, created_at, updated_at)
         VALUES ('a', 'shared', 'Shared', 'UTC', $1, $1),
                ('b', 'shared', 'Foreign shared', 'UTC', $1, $1),
                ('b', 'foreign-only', 'Foreign', 'UTC', $1, $1)`,
        [createdAt],
      );
      // Active assignments without their own schedule need their resource's default.
      await client.query(
        `UPDATE ${s}.resources SET default_schedule_id = 'shared' WHERE id IN ('alpha', 'beta')`,
      );
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(client: Client, command: UpsertBookingType): Promise<CommandResult> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]!.result;
}

async function aggregate(client: Client) {
  const parents = await client.query(
    `SELECT * FROM ${s}.booking_types WHERE tenant_id IN ('a', 'b') ORDER BY tenant_id, id`,
  );
  const assignments = await client.query(
    `SELECT * FROM ${s}.booking_type_assignments
     WHERE tenant_id IN ('a', 'b') ORDER BY tenant_id, booking_type_id, resource_id`,
  );
  return { parents: parents.rows, assignments: assignments.rows };
}

async function rejectsWithoutWrites(client: Client, command: unknown, code: string): Promise<void> {
  const before = await aggregate(client);
  await client.query("SAVEPOINT invalid_booking_type");
  await expect(
    client.query(`SELECT ${s}.execute_command($1::jsonb)`, [JSON.stringify(command)]),
  ).rejects.toMatchObject({ code });
  await client.query("ROLLBACK TO SAVEPOINT invalid_booking_type");
  await client.query("RELEASE SAVEPOINT invalid_booking_type");
  expect(await aggregate(client)).toEqual(before);
  expect((await client.query("SELECT 1 AS usable")).rows).toEqual([{ usable: 1 }]);
}

function wire(command: UpsertBookingType) {
  return { v: 1, ...command };
}

// ADR-0015; DEC016/DEC017; R3/R5 and draft edge case 14.
describe("atomic booking-type aggregate replacement", () => {
  it("preserves approval policy across legacy writes and accepts an explicit opt-out", async () => {
    await withCandidate(async (client) => {
      const policy = upsert();
      policy.bookingType.requiresConfirmation = true;
      expect(await execute(client, policy)).toEqual(success);
      expect(await execute(client, upsert())).toEqual(success);
      expect((await aggregate(client)).parents[0].requires_confirmation).toBe(true);
      policy.bookingType.requiresConfirmation = false;
      expect(await execute(client, policy)).toEqual(success);
      expect((await aggregate(client)).parents[0].requires_confirmation).toBe(false);
    });
  });

  it("inserts every configuration field, preserves null schedules and counts only the parent", async () => {
    await withCandidate(async (client) => {
      const command = upsert();
      expect(await execute(client, command)).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents).toEqual([
        {
          tenant_id: "a",
          version: 1,
          id: "consultation",
          name: "Consultation",
          slug: "consultation",
          duration_minutes: 30,
          slot_interval_minutes: 15,
          buffer_before_minutes: 5,
          buffer_after_minutes: 10,
          min_notice_minutes: 60,
          booking_window: { kind: "rolling", days: 90 },
          metadata: command.bookingType.metadata,
          archived_at: null,
          assignment_strategy: "collective",
          last_awarded_resource_id: null,
          per_day_limit: null,
          requires_confirmation: false,
          per_week_limit: null,
          limit_time_zone: null,
          created_at: new Date(createdAt),
          updated_at: new Date(createdAt),
        },
      ]);
      expect(stored.assignments).toEqual([
        {
          tenant_id: "a",
          booking_type_id: "consultation",
          resource_id: "alpha",
          schedule_id: "shared",
        },
        { tenant_id: "a", booking_type_id: "consultation", resource_id: "beta", schedule_id: null },
      ]);
      expect(await execute(client, command)).toEqual(success);
      expect(await aggregate(client)).toEqual({
        ...stored,
        parents: stored.parents.map((parent) => ({ ...parent, version: 2 })),
      });
    });
  });

  it("replaces all mutable fields and assignments while preserving creation time", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, upsert())).toEqual(success);
      const command = upsert();
      command.bookingType = {
        ...command.bookingType,
        name: "Extended consultation",
        slug: null,
        durationMinutes: 45,
        slotIntervalMinutes: 5,
        bufferBeforeMinutes: 0,
        bufferAfterMinutes: 20,
        minNoticeMinutes: 0,
        bookingWindow: { kind: "rolling", days: 0 },
        assignments: [{ resourceId: "beta", scheduleId: "shared" }],
        metadata: {},
        archivedAt: updatedAt,
        createdAt: updatedAt,
        updatedAt,
      };
      expect(await execute(client, command)).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents).toEqual([
        expect.objectContaining({
          name: "Extended consultation",
          slug: null,
          duration_minutes: 45,
          slot_interval_minutes: 5,
          buffer_before_minutes: 0,
          buffer_after_minutes: 20,
          min_notice_minutes: 0,
          booking_window: { kind: "rolling", days: 0 },
          metadata: {},
          archived_at: new Date(updatedAt),
          created_at: new Date(createdAt),
          updated_at: new Date(updatedAt),
        }),
      ]);
      expect(stored.assignments).toEqual([
        {
          tenant_id: "a",
          booking_type_id: "consultation",
          resource_id: "beta",
          schedule_id: "shared",
        },
      ]);

      command.bookingType.assignments = [];
      command.bookingType.archivedAt = null;
      expect(await execute(client, command)).toEqual(success);
      expect((await aggregate(client)).assignments).toEqual([]);
      expect((await aggregate(client)).parents[0]).toMatchObject({
        archived_at: null,
        created_at: new Date(createdAt),
      });
    });
  });

  it("R5: isolates equal parent, resource, schedule and slug IDs in different tenants", async () => {
    await withCandidate(async (client) => {
      const foreign = upsert();
      foreign.tenantId = "b";
      foreign.bookingType.tenantId = "b";
      expect(await execute(client, foreign)).toEqual(success);
      const foreignState = await aggregate(client);

      const command = upsert();
      expect(await execute(client, command)).toEqual(success);
      command.bookingType.assignments = [];
      command.bookingType.name = "Local replacement";
      expect(await execute(client, command)).toEqual(success);
      const stored = await aggregate(client);
      expect(stored.parents.filter((row) => row.tenant_id === "b")).toEqual(foreignState.parents);
      expect(stored.assignments).toEqual(foreignState.assignments);
    });
  });

  it.each([
    { reference: "resource", id: "missing" },
    { reference: "resource", id: "foreign-only" },
    { reference: "schedule", id: "missing" },
    { reference: "schedule", id: "foreign-only" },
  ])(
    "R3/R5: rolls back a $reference reference to $id on insert and update",
    async ({ reference, id }) => {
      await withCandidate(async (client) => {
        const command = upsert();
        // Alpha inserts first; beta's failure must undo it and restore the old aggregate.
        command.bookingType.assignments = [
          { resourceId: "alpha", scheduleId: null },
          {
            resourceId: reference === "resource" ? id : "beta",
            scheduleId: reference === "schedule" ? id : null,
          },
        ];
        await rejectsWithoutWrites(client, wire(command), "23503");

        expect(await execute(client, upsert())).toEqual(success);
        command.bookingType.name = "Must roll back";
        command.bookingType.updatedAt = updatedAt;
        await rejectsWithoutWrites(client, wire(command), "23503");
      });
    },
  );

  it("rejects duplicate resources and nested tenant mismatch on insert and update", async () => {
    await withCandidate(async (client) => {
      const duplicate = upsert();
      duplicate.bookingType.assignments = [
        { resourceId: "alpha", scheduleId: null },
        { resourceId: "alpha", scheduleId: "shared" },
      ];
      const foreign = upsert();
      foreign.bookingType.tenantId = "b";
      for (const command of [duplicate, foreign]) {
        await rejectsWithoutWrites(client, wire(command), "22023");
      }

      expect(await execute(client, upsert())).toEqual(success);
      for (const command of [duplicate, foreign]) {
        await rejectsWithoutWrites(client, wire(command), "22023");
      }
    });
  });

  it("rolls back a same-tenant slug collision without replacing existing assignments", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, upsert())).toEqual(success);
      const other = upsert();
      other.bookingType.id = "other";
      other.bookingType.slug = "other";
      expect(await execute(client, other)).toEqual(success);
      other.bookingType.slug = "consultation";
      other.bookingType.assignments = [];

      // A taken slug is an expected outcome (review SV3, DEC011), not a driver error.
      const before = await aggregate(client);
      expect(await execute(client, other)).toEqual({ ok: false, reason: "slug_taken" });
      expect(await aggregate(client)).toEqual(before);
    });
  });

  it("rejects malformed configuration and later assignment shapes without partial writes", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, upsert())).toEqual(success);
      const patches: Record<string, unknown>[] = [
        { name: null },
        { slug: 1 },
        { durationMinutes: 0 },
        { slotIntervalMinutes: 0 },
        { bufferBeforeMinutes: -1 },
        { bufferAfterMinutes: 1.5 },
        { minNoticeMinutes: 2147483648 },
        { bufferBeforeMinutes: 527041 },
        { bufferAfterMinutes: 527041 },
        { durationMinutes: "30" },
        { bookingWindow: null },
        { bookingWindow: { kind: "unknown", days: 90 } },
        { bookingWindow: { kind: "rolling", days: -1 } },
        { metadata: [] },
        { archivedAt: "infinity" },
        { assignments: [{ resourceId: "alpha", scheduleId: null }, { resourceId: "beta" }] },
        {
          assignments: [
            { resourceId: "alpha", scheduleId: null },
            { resourceId: "beta", scheduleId: 1 },
          ],
        },
      ];
      for (const field of Object.keys(upsert().bookingType)) {
        const bookingType: Record<string, unknown> = { ...upsert().bookingType };
        delete bookingType[field];
        await rejectsWithoutWrites(client, { ...wire(upsert()), bookingType }, "22023");
      }
      for (const patch of patches) {
        const bookingType = { ...upsert().bookingType, name: "Must roll back", ...patch };
        await rejectsWithoutWrites(client, { ...wire(upsert()), bookingType }, "22023");
      }
    });
  });
});
