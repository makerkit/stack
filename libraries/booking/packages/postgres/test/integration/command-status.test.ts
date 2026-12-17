import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { insertAllocation } from "../fixtures/schema-seed.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Status";
const s = quoteSchemaName(schema);
const createdAt = "2026-02-01T00:00:00.000Z";
const eventAt = "2026-02-02T12:00:00.123Z";
const startsAt = "2026-02-10T09:00:00.000Z";
const endsAt = "2026-02-10T09:30:00.000Z";
type SetStatus = Extract<BookingCommand, { type: "booking.setStatus" }>;
const success = { ok: true, replayed: false, bookingId: "b1", affected: 1 };

function cancel(): SetStatus {
  return {
    type: "booking.setStatus",
    tenantId: "a",
    bookingId: "b1",
    expectedVersion: 1,
    status: "cancelled",
    blocking: false,
    cancellation: { at: eventAt, reason: "Change of plans" },
    idempotency: {
      scope: "bookings.cancel",
      key: "cancel",
      requestHash: "cancel-hash",
      expiresAt: "9999-01-01T00:00:00.000Z",
    },
    event: {
      id: "cancelled",
      tenantId: "a",
      bookingId: "b1",
      type: "cancelled",
      at: eventAt,
      payload: { v: 1, reason: "Change of plans" },
    },
  };
}

function reactivate(): SetStatus {
  const command = cancel();
  return {
    ...command,
    expectedVersion: 2,
    status: "confirmed",
    blocking: true,
    cancellation: null,
    idempotency: { ...command.idempotency!, key: "reactivate", requestHash: "reactivate-hash" },
    // The adapter preserves the supplied event; it does not invent a new event type.
    event: { ...command.event, id: "reactivate", type: "created", payload: { v: 1 } },
  };
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      for (const tenant of ["a", "b"]) {
        await client.query(
          `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
           VALUES ($1, 'r', 'person', 'Host', $2, $2),
                  ($1, 'r2', 'room', 'Room', $2, $2)`,
          [tenant, createdAt],
        );
        await client.query(
          `INSERT INTO ${s}.booking_types
             (tenant_id, id, name, duration_minutes, created_at, updated_at)
           VALUES ($1, 'bt', 'Visit', 30, $2, $2)`,
          [tenant, createdAt],
        );
        await client.query(
          `INSERT INTO ${s}.bookings
             (tenant_id, id, booking_type_id, status, starts_at, ends_at, created_at, updated_at)
           VALUES ($1, 'b1', 'bt', 'confirmed', $2, $3, $4, $4),
                  ($1, $5, 'bt', 'confirmed', $2, $3, $4, $4)`,
          [tenant, startsAt, endsAt, createdAt, `${tenant}-only`],
        );
        for (const resourceId of ["r2", "r"]) {
          await insertAllocation(client, schema, {
            id: `existing-${resourceId}`,
            tenantId: tenant,
            resourceId,
          });
        }
      }
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(
  client: Client,
  command: BookingCommand,
): Promise<CommandResult | undefined> {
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

async function expectRejectedWithoutWrites(
  client: Client,
  command: SetStatus,
  code: string,
): Promise<void> {
  const before = await state(client);
  await client.query("SAVEPOINT rejected_status");
  await expect(execute(client, command)).rejects.toMatchObject({ code });
  await client.query("ROLLBACK TO SAVEPOINT rejected_status");
  await client.query("RELEASE SAVEPOINT rejected_status");
  expect(await state(client)).toEqual(before);
}

// ADR-0003/0004/0010/0011/0015; N7, R2/R3/R4/R5, I4.
describe("booking.setStatus", () => {
  it("I4: cancellation updates all flags, version and supplied event, preserves identities and replays", async () => {
    await withCandidate(async (client) => {
      const original = await client.query(`SELECT to_jsonb(b) - ARRAY[
        'status', 'cancelled_at', 'cancellation_reason', 'version', 'updated_at'
        ] AS row FROM ${s}.bookings b ORDER BY tenant_id, id`);
      const allocations = await client.query(`SELECT to_jsonb(a) - 'blocking' AS row
        FROM ${s}.allocations a ORDER BY tenant_id, id`);
      expect(await execute(client, cancel())).toEqual(success);
      expect(
        (
          await client.query(`SELECT status, version, cancellation_reason,
        cancelled_at = '${eventAt}'::timestamptz AS cancellation_matches,
        updated_at = '${eventAt}'::timestamptz AS updated_matches
        FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`)
        ).rows,
      ).toEqual([
        {
          status: "cancelled",
          version: 2,
          cancellation_reason: "Change of plans",
          cancellation_matches: true,
          updated_matches: true,
        },
      ]);
      expect(
        (
          await client.query(`SELECT tenant_id, resource_id, blocking
        FROM ${s}.allocations ORDER BY tenant_id, resource_id`)
        ).rows,
      ).toEqual([
        { tenant_id: "a", resource_id: "r", blocking: false },
        { tenant_id: "a", resource_id: "r2", blocking: false },
        { tenant_id: "b", resource_id: "r", blocking: true },
        { tenant_id: "b", resource_id: "r2", blocking: true },
      ]);
      expect(
        (
          await client.query(`SELECT to_jsonb(b) - ARRAY[
        'status', 'cancelled_at', 'cancellation_reason', 'version', 'updated_at'
        ] AS row FROM ${s}.bookings b ORDER BY tenant_id, id`)
        ).rows,
      ).toEqual(original.rows);
      expect(
        (
          await client.query(`SELECT to_jsonb(a) - 'blocking' AS row
        FROM ${s}.allocations a ORDER BY tenant_id, id`)
        ).rows,
      ).toEqual(allocations.rows);
      expect(
        (
          await client.query(`SELECT id, type, payload,
        occurred_at = '${eventAt}'::timestamptz AS at_matches
        FROM ${s}.booking_events WHERE tenant_id = 'a' AND booking_id = 'b1'`)
        ).rows,
      ).toEqual([
        { id: "cancelled", type: "cancelled", payload: cancel().event.payload, at_matches: true },
      ]);
      const after = await state(client);
      expect(await execute(client, cancel())).toEqual({ ...success, replayed: true, affected: 0 });
      expect(await state(client)).toEqual(after);
      const mismatch = cancel();
      mismatch.idempotency = { ...mismatch.idempotency!, requestHash: "different" };
      expect(await execute(client, mismatch)).toEqual({
        ok: false,
        reason: "idempotency_mismatch",
      });
      expect(await state(client)).toEqual(after);
    });
  });

  it("N7/R2: cancel, rebook, reactivate returns success/success/conflict and rolls back every flag and claim", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, cancel())).toEqual(success);
      const rebook: BookingCommand = {
        type: "booking.create",
        tenantId: "a",
        idempotency: null,
        booking: {
          id: "replacement",
          tenantId: "a",
          bookingTypeId: "bt",
          status: "confirmed",
          startsAt,
          endsAt,
          version: 1,
          cancellation: null,
          attendees: [],
          metadata: {},
          createdAt,
          updatedAt: createdAt,
          // Conflict on the second resource proves an earlier flag update is rolled back.
          allocations: [
            {
              resourceId: "r2",
              startsAt,
              endsAt,
              blockedStartsAt: startsAt,
              blockedEndsAt: endsAt,
            },
          ],
        },
        event: {
          ...cancel().event,
          id: "replacement-created",
          bookingId: "replacement",
          type: "created",
          payload: { v: 1 },
        },
      };
      expect(await execute(client, rebook)).toEqual({ ...success, bookingId: "replacement" });
      const before = await state(client);
      expect(await execute(client, reactivate())).toEqual({ ok: false, reason: "conflict" });
      expect(await state(client)).toEqual(before);
      await client.query(`DELETE FROM ${s}.allocations
        WHERE tenant_id = 'a' AND booking_id = 'replacement'`);
      expect(await execute(client, reactivate())).toEqual(success);
      expect(
        (
          await client.query(`SELECT status, version, cancelled_at, cancellation_reason
        FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`)
        ).rows,
      ).toEqual([
        { status: "confirmed", version: 3, cancelled_at: null, cancellation_reason: null },
      ]);
      expect(
        (
          await client.query(`SELECT blocking FROM ${s}.allocations
        WHERE tenant_id = 'a' AND booking_id = 'b1'`)
        ).rows,
      ).toEqual([{ blocking: true }, { blocking: true }]);
    });
  });

  it.each(["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const)(
    "I4: derives allocation blocking for the supplied %s status",
    async (status) => {
      await withCandidate(async (client) => {
        const command = cancel();
        command.status = status;
        command.blocking = ["held", "pending", "confirmed"].includes(status);
        command.cancellation = status === "cancelled" ? { at: eventAt, reason: null } : null;
        command.idempotency = null;

        expect(await execute(client, command)).toEqual(success);
        expect(
          (
            await client.query(`SELECT status, version, cancellation_reason,
          cancelled_at IS NULL AS cancellation_is_null
          FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'b1'`)
          ).rows,
        ).toEqual([
          {
            status,
            version: 2,
            cancellation_reason: null,
            cancellation_is_null: status !== "cancelled",
          },
        ]);
        expect(
          (
            await client.query(`SELECT blocking FROM ${s}.allocations
          WHERE tenant_id = 'a' AND booking_id = 'b1'`)
          ).rows,
        ).toEqual([{ blocking: command.blocking }, { blocking: command.blocking }]);
      });
    },
  );

  it("takes every resource lock before booking writes and updates allocations in C order", async () => {
    await withCandidate(async (client) => {
      await client.query(`CREATE TABLE ${s}.allocation_order (ordinal serial, resource_id text);
        CREATE FUNCTION ${s}.assert_status_locks() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          IF EXISTS (
            SELECT 1
            FROM (
              SELECT hashtextextended(jsonb_build_array('a', resource)::text, 0) AS key
              FROM unnest(ARRAY['r', 'r2']) resource
            ) expected
            WHERE NOT EXISTS (
              SELECT 1
              FROM pg_catalog.pg_locks held
              WHERE held.pid = pg_backend_pid()
                AND held.locktype = 'advisory'
                AND held.granted
                AND held.objsubid = 1
                AND held.classid::bigint = ((expected.key >> 32) & 4294967295)
                AND held.objid::bigint = (expected.key & 4294967295)
            )
          ) THEN
            RAISE EXCEPTION 'missing_resource_lock';
          END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER assert_status_locks BEFORE UPDATE ON ${s}.bookings
          FOR EACH ROW EXECUTE FUNCTION ${s}.assert_status_locks();
        CREATE FUNCTION ${s}.record_allocation_order() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          INSERT INTO ${s}.allocation_order (resource_id) VALUES (NEW.resource_id);
          RETURN NEW;
        END $body$;
        CREATE TRIGGER record_allocation_order AFTER UPDATE ON ${s}.allocations
          FOR EACH ROW EXECUTE FUNCTION ${s}.record_allocation_order()`);

      expect(await execute(client, cancel())).toEqual(success);
      expect(
        (
          await client.query(`SELECT resource_id FROM ${s}.allocation_order
        ORDER BY ordinal`)
        ).rows,
      ).toEqual([{ resource_id: "r" }, { resource_id: "r2" }]);
    });
  });

  it.each(["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const)(
    "rejects an inconsistent blocking flag for %s before writes",
    async (status) => {
      await withCandidate(async (client) => {
        const command = cancel();
        command.status = status;
        command.blocking = !["held", "pending", "confirmed"].includes(status);
        await expectRejectedWithoutWrites(client, command, "22023");
      });
    },
  );

  it.each(["missing", "foreign", "stale"])(
    "R5: %s target appends no event or claim",
    async (kind) => {
      await withCandidate(async (client) => {
        const command = cancel();
        if (kind === "stale") {
          command.expectedVersion = 2;
        } else {
          command.bookingId = kind === "foreign" ? "b-only" : "missing";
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

  it("R3: late event failure rolls back status, cancellation, all flags, version and claim", async () => {
    await withCandidate(async (client) => {
      await client.query(`INSERT INTO ${s}.booking_events
        (sequence, tenant_id, id, booking_id, type, payload, occurred_at)
        VALUES (1, 'a', 'cancelled', 'b1', 'created', '{}', '${createdAt}')`);
      await expectRejectedWithoutWrites(client, cancel(), "23505");
      const command = cancel();
      command.idempotency = null;
      command.event = { ...command.event, id: "new-event" };
      expect(await execute(client, command)).toEqual(success);
      expect(
        (
          await client.query(`SELECT count(*)::int AS count
        FROM ${s}.idempotency_keys WHERE tenant_id = 'a'`)
        ).rows,
      ).toEqual([{ count: 0 }]);
    });
  });
});
