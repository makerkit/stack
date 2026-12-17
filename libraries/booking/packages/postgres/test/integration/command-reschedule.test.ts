import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import pg from "pg";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { insertAllocation, seedSchema } from "../fixtures/schema-seed.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Reschedule";
const s = quoteSchemaName(schema);
const startsAt = "2026-02-10T09:15:00.000Z";
const endsAt = "2026-02-10T09:45:00.000Z";
const eventAt = "2026-02-01T12:00:00.000Z";
type Reschedule = Extract<BookingCommand, { type: "booking.reschedule" }>;

function reschedule(): Reschedule {
  return {
    type: "booking.reschedule",
    tenantId: "a",
    bookingId: "b1",
    expectedVersion: 1,
    idempotency: {
      scope: "bookings.reschedule",
      key: "move",
      requestHash: "hash",
      expiresAt: "9999-01-01T00:00:00.000Z",
    },
    startsAt,
    endsAt,
    allocations: ["r2", "r"].map((resourceId) => ({
      resourceId,
      startsAt,
      endsAt,
      blockedStartsAt: "2026-02-10T09:10:00.000Z",
      blockedEndsAt: "2026-02-10T09:50:00.000Z",
    })),
    event: {
      id: "rescheduled",
      tenantId: "a",
      bookingId: "b1",
      type: "rescheduled",
      at: eventAt,
      payload: { v: 1, from: "2026-02-10T09:00:00.000Z", to: startsAt },
    },
  };
}

async function installAndSeed(client: Client): Promise<void> {
  await installCommandCandidate(client, schema);
  await seedSchema(client, schema);
  // Arbitrary storage IDs prove rescheduling updates rows rather than recreating them.
  for (const resourceId of ["r", "r2"]) {
    await insertAllocation(client, schema, { id: `existing-${resourceId}`, resourceId });
  }
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installAndSeed(client);
    await client.query("BEGIN");
    try {
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(client: Client, command: Reschedule): Promise<CommandResult | undefined> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]?.result;
}

async function state(client: Client): Promise<unknown> {
  const result = await client.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY tenant_id, id) FROM ${s}.bookings b) AS bookings,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY tenant_id, id) FROM ${s}.allocations a) AS allocations,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY tenant_id, id) FROM ${s}.booking_events e) AS events,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY tenant_id, scope, key) FROM ${s}.idempotency_keys i) AS claims`);
  return result.rows;
}

const success = { ok: true, replayed: false, bookingId: "b1", affected: 1 };

// ADR-0003/0010/0011/0015; N6/D8, R1/R3/R4/R5.
describe("booking.reschedule in place", () => {
  it("N6/D8: a self-overlapping 15-minute move preserves identities, increments once and replays", async () => {
    await withCandidate(async (client) => {
      const command = reschedule();
      const untouched = await client.query(`SELECT to_jsonb(b) AS row FROM ${s}.bookings b
        WHERE tenant_id = 'b' ORDER BY id`);
      const original = await client.query(`SELECT created_at, metadata, status, cancelled_at,
        cancellation_reason FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`);
      const before = await client.query<{ updated_at: Date }>(
        `SELECT updated_at FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`,
      );
      const previousUpdatedAt = before.rows[0]!.updated_at.toISOString();

      expect(await execute(client, command)).toEqual(success);
      // updated_at never goes backwards (review round 3, DEC013): it is the event time,
      // or the stored value + 1 ms when the event time is not later.
      expect(
        (
          await client.query(`SELECT id, version,
        starts_at = '${startsAt}'::timestamptz AS starts_match,
        ends_at = '${endsAt}'::timestamptz AS ends_match,
        (updated_at >= '${eventAt}'::timestamptz
          AND updated_at > '${previousUpdatedAt}'::timestamptz) AS updated_match
        FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`)
        ).rows,
      ).toEqual([
        { id: "b1", version: 2, starts_match: true, ends_match: true, updated_match: true },
      ]);
      expect(
        (
          await client.query(`SELECT created_at, metadata, status, cancelled_at,
        cancellation_reason FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`)
        ).rows,
      ).toEqual(original.rows);
      expect(
        (
          await client.query(`SELECT id, resource_id, blocking,
        starts_at = '${startsAt}'::timestamptz AS starts_match,
        ends_at = '${endsAt}'::timestamptz AS ends_match,
        blocked_starts_at = '2026-02-10T09:10:00.000Z'::timestamptz AS buffer_start_match,
        blocked_ends_at = '2026-02-10T09:50:00.000Z'::timestamptz AS buffer_end_match
        FROM ${s}.allocations WHERE tenant_id = 'a' AND booking_id = 'b1'
        ORDER BY resource_id`)
        ).rows,
      ).toEqual(
        ["r", "r2"].map((resourceId) => ({
          id: `existing-${resourceId}`,
          resource_id: resourceId,
          blocking: true,
          starts_match: true,
          ends_match: true,
          buffer_start_match: true,
          buffer_end_match: true,
        })),
      );
      expect(
        (
          await client.query(`SELECT id, type, payload,
        occurred_at = (SELECT updated_at FROM ${s}.bookings
          WHERE tenant_id = 'a' AND id = 'b1') AS at_match
        FROM ${s}.booking_events WHERE tenant_id = 'a' AND booking_id = 'b1'`)
        ).rows,
      ).toEqual([
        {
          id: command.event.id,
          type: command.event.type,
          payload: command.event.payload,
          at_match: true,
        },
      ]);
      expect(
        (
          await client.query(`SELECT to_jsonb(b) AS row FROM ${s}.bookings b
        WHERE tenant_id = 'b' ORDER BY id`)
        ).rows,
      ).toEqual(untouched.rows);
      const after = await state(client);
      expect(await execute(client, command)).toEqual({ ...success, replayed: true, affected: 0 });
      expect(await state(client)).toEqual(after);
      command.idempotency = { ...command.idempotency!, requestHash: "different" };
      expect(await execute(client, command)).toEqual({ ok: false, reason: "idempotency_mismatch" });
      expect(await state(client)).toEqual(after);
    });
  });

  it("R1/R3: another booking's buffered conflict rolls back earlier allocation updates, event and claim", async () => {
    await withCandidate(async (client) => {
      await insertAllocation(client, schema, {
        id: "other",
        bookingId: "b2",
        resourceId: "r2",
        startsAt: "2026-02-10T09:45:00.000Z",
        endsAt: "2026-02-10T10:15:00.000Z",
      });
      const before = await state(client);
      expect(await execute(client, reschedule())).toEqual({ ok: false, reason: "conflict" });
      expect(await state(client)).toEqual(before);
      await client.query(`DELETE FROM ${s}.allocations WHERE tenant_id = 'a' AND id = 'other'`);
      // The failed command did not consume its key or version.
      expect(await execute(client, reschedule())).toEqual(success);
    });
  });

  it.each(["missing", "foreign", "stale"])(
    "R5: %s target returns the precise failure without writes",
    async (kind) => {
      await withCandidate(async (client) => {
        const command = reschedule();
        if (kind === "stale") command.expectedVersion = 2;
        else {
          command.bookingId = kind === "foreign" ? "b-booking" : "missing";
          command.event = { ...command.event, bookingId: command.bookingId };
        }
        const before = await state(client);
        expect(await execute(client, command)).toEqual({
          ok: false,
          reason: kind === "stale" ? "version_mismatch" : "not_found",
        });
        expect(await state(client)).toEqual(before);
      });
    },
  );

  it.each(["add", "remove", "replace"])(
    "rejects a resource-set %s without changing rows or claims",
    async (change) => {
      await withCandidate(async (client) => {
        const command = reschedule();
        if (change === "remove") command.allocations.pop();
        else if (change === "add")
          command.allocations.push({ ...command.allocations[0]!, resourceId: "a-resource" });
        else command.allocations[0]!.resourceId = "a-resource";
        const before = await state(client);
        await client.query("SAVEPOINT invalid_resources");
        await expect(execute(client, command)).rejects.toMatchObject({
          code: "22023",
          message: "command_invalid",
        });
        await client.query("ROLLBACK TO SAVEPOINT invalid_resources");
        await client.query("RELEASE SAVEPOINT invalid_resources");
        expect(await state(client)).toEqual(before);
      });
    },
  );

  it("takes existing resource locks before writes and updates allocations in C order", async () => {
    await withCandidate(async (client) => {
      await client.query(`CREATE TABLE ${s}.allocation_order (ordinal serial, resource_id text);
        CREATE FUNCTION ${s}.assert_reschedule_locks() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          IF EXISTS (
            SELECT 1
            FROM (
              SELECT hashtextextended(jsonb_build_array('a', resource)::text, 0) AS key
              FROM unnest(ARRAY['r', 'r2']) resource
            ) expected
            WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_locks held
              WHERE held.pid = pg_backend_pid()
                AND held.locktype = 'advisory'
                AND held.granted
                AND held.objsubid = 1
                AND held.classid::bigint = ((expected.key >> 32) & 4294967295)
                AND held.objid::bigint = (expected.key & 4294967295)
            )
          ) THEN RAISE EXCEPTION 'missing_resource_lock'; END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER assert_reschedule_locks BEFORE UPDATE ON ${s}.bookings
          FOR EACH ROW EXECUTE FUNCTION ${s}.assert_reschedule_locks();
        CREATE FUNCTION ${s}.record_allocation_order() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          INSERT INTO ${s}.allocation_order (resource_id) VALUES (NEW.resource_id);
          RETURN NEW;
        END $body$;
        CREATE TRIGGER record_allocation_order AFTER UPDATE ON ${s}.allocations
          FOR EACH ROW EXECUTE FUNCTION ${s}.record_allocation_order()`);
      const command = reschedule();
      command.idempotency = null;
      expect(await execute(client, command)).toEqual(success);
      expect(
        (await client.query(`SELECT resource_id FROM ${s}.allocation_order ORDER BY ordinal`)).rows,
      ).toEqual([{ resource_id: "r" }, { resource_id: "r2" }]);
    });
  });

  it("R3: a late event failure rolls back times, version and claim", async () => {
    await withCandidate(async (client) => {
      await client.query(`INSERT INTO ${s}.booking_events (sequence, tenant_id, id, booking_id, type, payload, occurred_at)
        VALUES (1, 'a', 'rescheduled', 'b1', 'created', '{}', '${eventAt}')`);
      const before = await state(client);
      await client.query("SAVEPOINT late_failure");
      await expect(execute(client, reschedule())).rejects.toMatchObject({ code: "23505" });
      await client.query("ROLLBACK TO SAVEPOINT late_failure");
      await client.query("RELEASE SAVEPOINT late_failure");
      expect(await state(client)).toEqual(before);
      await client.query(
        `DELETE FROM ${s}.booking_events WHERE tenant_id = 'a' AND id = 'rescheduled'`,
      );
      expect(await execute(client, reschedule())).toEqual(success);
    });
  });

  it("preserves nonblocking allocations on a cancelled booking", async () => {
    await withCandidate(async (client) => {
      await client.query(`UPDATE ${s}.bookings SET status = 'cancelled', cancelled_at = '${eventAt}',
        cancellation_reason = 'Cancelled' WHERE tenant_id = 'a' AND id = 'b1'`);
      await client.query(
        `UPDATE ${s}.allocations SET blocking = false WHERE tenant_id = 'a' AND booking_id = 'b1'`,
      );
      await insertAllocation(client, schema, { id: "occupied", bookingId: "b2" });
      expect(await execute(client, reschedule())).toEqual(success);
      expect(
        (
          await client.query(`SELECT blocking FROM ${s}.allocations
        WHERE tenant_id = 'a' AND booking_id = 'b1'`)
        ).rows,
      ).toEqual([{ blocking: false }, { blocking: false }]);
      expect(
        (
          await client.query(`SELECT status, cancellation_reason,
        cancelled_at = '${eventAt}'::timestamptz AS at_match FROM ${s}.bookings
        WHERE tenant_id = 'a' AND id = 'b1'`)
        ).rows,
      ).toEqual([{ status: "cancelled", cancellation_reason: "Cancelled", at_match: true }]);
    });
  });
});

async function raceReschedules(
  clients: Client[],
  round: number,
): Promise<(CommandResult | undefined)[]> {
  const begun = await Promise.allSettled(
    clients.map((client) => client.query("BEGIN ISOLATION LEVEL READ COMMITTED")),
  );
  for (const result of begun) {
    if (result.status === "rejected") throw result.reason;
  }
  let release = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const attempts = clients.map(async (client, index) => {
    const command = reschedule();
    command.expectedVersion = round + 1;
    command.idempotency = { ...command.idempotency!, key: `race-${round}-${index}` };
    command.event = { ...command.event, id: `race-${round}-${index}` };
    await barrier;
    try {
      const result = await execute(client, command);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  release();
  const settled = await Promise.allSettled(attempts);
  const results = settled.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  return results;
}

it("two sessions with the same expectedVersion produce one update and one version_mismatch", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (setup) => {
    const clients = [
      new pg.Client({ connectionString: url }),
      new pg.Client({ connectionString: url }),
    ];
    try {
      await installAndSeed(setup);
      const connections = await Promise.allSettled(clients.map((client) => client.connect()));
      for (const connection of connections) {
        if (connection.status === "rejected") throw connection.reason;
      }
      const rounds = process.env.CI ? 200 : 1;
      for (let round = 0; round < rounds; round++) {
        const results = await raceReschedules(clients, round);
        expect(results.filter((result) => result?.ok)).toEqual([success]);
        expect(results.filter((result) => !result?.ok)).toEqual([
          { ok: false, reason: "version_mismatch" },
        ]);
        expect(
          (
            await setup.query(
              `SELECT version FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`,
            )
          ).rows,
        ).toEqual([{ version: round + 2 }]);
        expect(
          (
            await setup.query(`SELECT
          (SELECT count(*)::int FROM ${s}.booking_events WHERE tenant_id = 'a') AS events,
          (SELECT count(*)::int FROM ${s}.idempotency_keys WHERE tenant_id = 'a') AS claims`)
          ).rows,
        ).toEqual([{ events: round + 1, claims: round + 1 }]);
      }
    } finally {
      await Promise.allSettled(clients.map((client) => client.end()));
      await setup.query("ROLLBACK");
      await setup.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}, 300_000);
