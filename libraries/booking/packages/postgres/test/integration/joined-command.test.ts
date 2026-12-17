import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { executeCommand } from "../../src/internal/execute-command.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { migrate } from "../helpers/session.ts";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

const schema = "Joined_Command";
const s = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
const success = { ok: true, replayed: false, bookingId: "booking", affected: 1 };

function create(id = "booking"): Extract<BookingCommand, { type: "booking.create" }> {
  return {
    type: "booking.create",
    tenantId: "a",
    idempotency: null,
    booking: {
      id,
      tenantId: "a",
      bookingTypeId: "bt",
      status: "confirmed",
      startsAt: at,
      endsAt: end,
      version: 1,
      metadata: {},
      cancellation: null,
      createdAt: at,
      updatedAt: at,
      allocations: [
        { resourceId: "r", startsAt: at, endsAt: end, blockedStartsAt: at, blockedEndsAt: end },
      ],
      attendees: [],
    },
    event: {
      id: `${id}:event`,
      tenantId: "a",
      bookingId: id,
      type: "created",
      at,
      payload: { v: 1 },
    },
  };
}

function session(client: Client): SqlExecutor {
  return {
    async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
      const result = await client.query(sql, params);
      return { rows: result.rows as R[] };
    },
  };
}

async function fixture(run: (client: Client, transaction: SqlExecutor) => Promise<void>) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (client) => {
    await migrate({ client, schema });
    try {
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
         VALUES ('a', 'r', 'person', 'Host', $1, $1)`,
        [at],
      );
      await client.query(
        `INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes, created_at, updated_at)
         VALUES ('a', 'bt', 'Visit', 30, $1, $1)`,
        [at],
      );
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
         VALUES ('a', 'caller', 'person', 'Caller write', $1, $1)`,
        [at],
      );
      await run(client, session(client));
      await client.query(`UPDATE ${s}.resources SET name = 'Still usable'
        WHERE tenant_id = 'a' AND id = 'caller'`);
      await client.query("COMMIT");

      await withClient(url, async (observer) => {
        expect(
          (
            await observer.query(`SELECT name FROM ${s}.resources
          WHERE tenant_id = 'a' AND id = 'caller'`)
          ).rows,
        ).toEqual([{ name: "Still usable" }]);
      });
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function commandRows(client: Client) {
  return (
    await client.query(`SELECT
    (SELECT count(*)::int FROM ${s}.bookings WHERE tenant_id = 'a') AS bookings,
    (SELECT count(*)::int FROM ${s}.allocations WHERE tenant_id = 'a') AS allocations,
    (SELECT count(*)::int FROM ${s}.booking_events WHERE tenant_id = 'a') AS events`)
  ).rows;
}

// ADR-0003/0015/0020; R3, EC010/EC011.
describe("commands joined to caller transactions", () => {
  it("commits caller writes and the first booking after an overlapping create conflicts", async () => {
    await fixture(async (client, transaction) => {
      expect(await executeCommand(transaction, create(), { schema, transaction })).toEqual(success);
      const before = await commandRows(client);
      expect(await executeCommand(transaction, create("overlap"), { schema, transaction })).toEqual(
        { ok: false, reason: "conflict" },
      );
      expect(await commandRows(client)).toEqual(before);
    });
  });

  it("preserves caller writes after a malformed SQL command fails", async () => {
    await fixture(async (client, transaction) => {
      const command = create();
      command.event.tenantId = "other-tenant";
      const before = await commandRows(client);
      await expect(
        executeCommand(transaction, command, { schema, transaction }),
      ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
      expect(await commandRows(client)).toEqual(before);
    });
  });

  it("preserves caller writes after a version mismatch", async () => {
    await fixture(async (client, transaction) => {
      await executeCommand(transaction, create(), { schema, transaction });
      const command: BookingCommand = {
        type: "booking.setStatus",
        tenantId: "a",
        bookingId: "booking",
        expectedVersion: 2,
        status: "cancelled",
        blocking: false,
        cancellation: { at, reason: null },
        idempotency: null,
        event: { ...create().event, id: "cancel-event", type: "cancelled" },
      };
      const before = await commandRows(client);
      expect(await executeCommand(transaction, command, { schema, transaction })).toEqual({
        ok: false,
        reason: "version_mismatch",
      });
      expect(await commandRows(client)).toEqual(before);
    });
  });

  it.each(["P0001", "40P01", "40001"])(
    "rolls back all command writes after an injected late %s error without retry",
    async (code) => {
      await fixture(async (client, transaction) => {
        // A sequence is nontransactional, so it exposes retries even after savepoint rollback.
        await client.query(`CREATE SEQUENCE ${s}.attempts;
        CREATE FUNCTION ${s}.fail_event() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          PERFORM nextval('${s}.attempts');
          RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = 'private injected failure';
        END $body$;
        CREATE TRIGGER fail_event BEFORE INSERT ON ${s}.booking_events
          FOR EACH ROW EXECUTE FUNCTION ${s}.fail_event()`);
        const before = await commandRows(client);
        await expect(
          executeCommand(transaction, create(), { schema, transaction }),
        ).rejects.toMatchObject({
          code: code === "P0001" ? "ADAPTER_ERROR" : "CONCURRENCY_RETRY_EXHAUSTED",
          retryable: code !== "P0001",
        });
        expect(await commandRows(client)).toEqual(before);
        expect(
          (await client.query(`SELECT last_value::int AS attempts FROM ${s}.attempts`)).rows,
        ).toEqual([{ attempts: 1 }]);
      });
    },
  );

  it("rolls back successful command writes when result decoding fails", async () => {
    await fixture(async (client, transaction) => {
      const malformedResult: SqlExecutor = {
        async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
          const result = await transaction.query<R>(sql, params);
          return sql.startsWith("SELECT") ? { rows: [] } : result;
        },
      };
      const before = await commandRows(client);
      await expect(
        executeCommand(transaction, create(), { schema, transaction: malformedResult }),
      ).rejects.toMatchObject({ details: { reason: "command_result_invalid" } });
      expect(await commandRows(client)).toEqual(before);
    });
  });
});
