import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Idempotency";
const s = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
const past = "2000-01-01T00:00:00.000Z";
const future = "9999-01-01T00:00:00.000Z";
type Create = Extract<BookingCommand, { type: "booking.create" }>;

function create(id = "booking", tenantId = "a", scope = "create"): Create {
  return {
    type: "booking.create",
    tenantId,
    idempotency: { scope, key: "key", requestHash: "hash", expiresAt: future },
    booking: {
      id,
      tenantId,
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
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: null,
          externalId: null,
          role: null,
          metadata: {},
        },
      ],
    },
    event: { id: `${id}:event`, tenantId, bookingId: id, type: "created", at, payload: { v: 1 } },
  };
}

const success = (bookingId: string, replayed = false): CommandResult => ({
  ok: true,
  bookingId,
  replayed,
  affected: replayed ? 0 : 1,
});

async function execute(client: Client, command: BookingCommand): Promise<CommandResult> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]!.result;
}

async function setup(client: Client): Promise<void> {
  await installCommandCandidate(client, schema);
  await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
    SELECT tenant, 'r', 'person', 'Host' FROM unnest(ARRAY['a', 'b']) tenant;
    INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes)
    SELECT tenant, 'bt', 'Visit', 30 FROM unnest(ARRAY['a', 'b']) tenant`);
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await setup(client);
    await client.query("BEGIN");
    try {
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function state(client: Client): Promise<unknown> {
  const tables: Record<string, unknown> = {};
  for (const table of [
    "bookings",
    "allocations",
    "attendees",
    "booking_events",
    "idempotency_keys",
  ]) {
    tables[table] = (
      await client.query(
        `SELECT to_jsonb(t) AS row FROM ${s}.${table} t ORDER BY to_jsonb(t)::text`,
      )
    ).rows;
  }
  return tables;
}

async function seedClaim(
  client: Client,
  values: { bookingId?: string | null; version?: number; expiresAt?: string } = {},
): Promise<void> {
  await client.query(
    `INSERT INTO ${s}.idempotency_keys
    (tenant_id, scope, key, request_hash, hash_version, booking_id, expires_at)
    VALUES ('a', 'create', 'key', 'hash', $1, $2, $3)`,
    [values.version ?? 1, values.bookingId ?? null, values.expiresAt ?? future],
  );
}

describe("command idempotency (ADR-0011/0015, I8/R4; DEC013–DEC016)", () => {
  it("completes the supplied claim and replays the stored current booking without writes", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, create())).toEqual(success("booking"));
      expect(
        (
          await client.query(`SELECT scope, key, request_hash, hash_version, booking_id,
        expires_at = '${future}'::timestamptz AS expiry_match
        FROM ${s}.idempotency_keys WHERE tenant_id = 'a'`)
        ).rows,
      ).toEqual([
        {
          scope: "create",
          key: "key",
          request_hash: "hash",
          hash_version: 1,
          booking_id: "booking",
          expiry_match: true,
        },
      ]);
      await client.query(
        `UPDATE ${s}.bookings SET status = 'cancelled', version = 2 WHERE tenant_id = 'a' AND id = 'booking'`,
      );
      const before = await state(client);
      // New generated IDs must not replace the stored reference or append another event.
      expect(await execute(client, create("twin"))).toEqual(success("booking", true));
      expect(await state(client)).toEqual(before);
    });
  });

  it("returns idempotency_mismatch without changing any command rows", async () => {
    await withCandidate(async (client) => {
      await execute(client, create());
      const before = await state(client);
      const twin = create("twin");
      twin.idempotency!.requestHash = "different";
      expect(await execute(client, twin)).toEqual({ ok: false, reason: "idempotency_mismatch" });
      expect(await state(client)).toEqual(before);
    });
  });

  it("scopes keys independently by tenant and operation", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, create())).toEqual(success("booking"));
      expect(await execute(client, create("booking", "b"))).toEqual(success("booking"));
      const otherScope = create("other", "a", "other-operation");
      otherScope.booking.status = "cancelled";
      expect(await execute(client, otherScope)).toEqual(success("other"));
      expect(
        (await client.query(`SELECT count(*)::int AS count FROM ${s}.idempotency_keys`)).rows,
      ).toEqual([{ count: 3 }]);
    });
  });

  it.each([past, "boundary"])(
    "replaces an expired claim at %s before comparing its hash/version",
    async (expiry) => {
      await withCandidate(async (client) => {
        await seedClaim(client, { version: 99, expiresAt: past });
        await client.query(
          `UPDATE ${s}.idempotency_keys SET request_hash = 'old' WHERE tenant_id = 'a'`,
        );
        if (expiry === "boundary") {
          // The CTE and function share the same millisecond clock: exercise inclusive expiry.
          const result = await client.query<{ result: CommandResult }>(
            `WITH expired AS (
          UPDATE ${s}.idempotency_keys SET expires_at = date_trunc('milliseconds', statement_timestamp())
          WHERE tenant_id = 'a' RETURNING key
        ) SELECT ${s}.execute_command($1::jsonb) AS result FROM expired`,
            [encodeCommand(create())],
          );
          expect(result.rows).toEqual([{ result: success("booking") }]);
        } else {
          expect(await execute(client, create())).toEqual(success("booking"));
        }
        expect(await execute(client, create("twin"))).toEqual(success("booking", true));
      });
    },
  );

  it.each([false, true])(
    "rolls back a conflict and its %s expired replacement, allowing retry",
    async (expired) => {
      await withCandidate(async (client) => {
        const occupied = create("occupied");
        occupied.idempotency = null;
        await execute(client, occupied);
        if (expired) await seedClaim(client, { expiresAt: past });
        const before = await state(client);
        expect(await execute(client, create())).toEqual({ ok: false, reason: "conflict" });
        expect(await state(client)).toEqual(before);
        await client.query(
          `UPDATE ${s}.allocations SET blocking = false WHERE tenant_id = 'a' AND booking_id = 'occupied'`,
        );
        expect(await execute(client, create())).toEqual(success("booking"));
      });
    },
  );

  it("rolls back a claim and aggregate on a late event failure", async () => {
    await withCandidate(async (client) => {
      await client.query(`CREATE FUNCTION ${s}.fail_event() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'injected_failure'; END $body$;
        CREATE TRIGGER fail_event BEFORE INSERT ON ${s}.booking_events
        FOR EACH ROW EXECUTE FUNCTION ${s}.fail_event()`);
      const before = await state(client);
      await client.query("SAVEPOINT command");
      await expect(execute(client, create())).rejects.toMatchObject({
        code: "P0001",
        message: "injected_failure",
      });
      await client.query("ROLLBACK TO SAVEPOINT command");
      expect(await state(client)).toEqual(before);
      await client.query(`DROP TRIGGER fail_event ON ${s}.booking_events`);
      expect(await execute(client, create())).toEqual(success("booking"));
    });
  });

  it.each([
    { version: 2, bookingId: "booking", reason: "idempotency_hash_version_unsupported" },
    { version: 1, bookingId: null, reason: "idempotency_state_invalid" },
    { version: 1, bookingId: "missing", reason: "idempotency_state_invalid" },
    { version: 1, bookingId: "foreign", reason: "idempotency_state_invalid" },
  ])("fails closed for invalid active claim $reason/$bookingId", async ({ reason, ...values }) => {
    await withCandidate(async (client) => {
      await execute(client, create("foreign", "b"));
      await seedClaim(client, values);
      const before = await state(client);
      await client.query("SAVEPOINT invalid_claim");
      await expect(execute(client, create())).rejects.toMatchObject({
        code: "PBC02",
        message: reason,
      });
      await client.query("ROLLBACK TO SAVEPOINT invalid_claim");
      expect(await state(client)).toEqual(before);
    });
  });

  it("purges only the tenant's claims at or before the inclusive cutoff, with exact affected", async () => {
    await withCandidate(async (client) => {
      await client.query(`INSERT INTO ${s}.idempotency_keys (tenant_id, scope, key, request_hash, expires_at)
        VALUES ('a', 'create', 'older', 'hash', '${past}'),
          ('a', 'create', 'equal', 'hash', '${at}'),
          ('a', 'other', 'equal', 'hash', '${at}'),
          ('a', 'create', 'later', 'hash', '${end}'),
          ('b', 'create', 'equal', 'hash', '${at}')`);
      const command: BookingCommand = {
        type: "idempotency.purgeExpired",
        tenantId: "a",
        before: at,
      };
      expect(await execute(client, command)).toEqual({
        ok: true,
        replayed: false,
        bookingId: null,
        affected: 3,
      });
      expect(
        (
          await client.query(
            `SELECT tenant_id, key FROM ${s}.idempotency_keys ORDER BY tenant_id, key`,
          )
        ).rows,
      ).toEqual([
        { tenant_id: "a", key: "later" },
        { tenant_id: "b", key: "equal" },
      ]);
      expect(await execute(client, command)).toEqual({
        ok: true,
        replayed: false,
        bookingId: null,
        affected: 0,
      });
    });
  });
});

// Real independent transactions: observe the twin waiting before releasing the claimant.
it.each(["COMMIT", "ROLLBACK"] as const)(
  "R4: twin waits for the first claimant's %s",
  async (finish) => {
    const url = await getWorkerDatabaseUrl(inject);
    await withClient(url, async (observer) => {
      try {
        await setup(observer);
        await withClient(url, async (first) => {
          await withClient(url, async (twin) => {
            await first.query("BEGIN");
            await twin.query("BEGIN");
            const pid = (await twin.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
              .rows[0]!.pid;
            let attempt: Promise<CommandResult> | undefined;
            try {
              expect(await execute(first, create())).toEqual(success("booking"));
              attempt = execute(twin, create("twin"));
              // Attach rejection handling immediately while observing the lock wait.
              void attempt.catch(() => {});
              await expect
                .poll(
                  async () =>
                    (
                      await observer.query<{ waiting: boolean }>(
                        "SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting",
                        [pid],
                      )
                    ).rows[0]!.waiting,
                )
                .toBe(true);
              await first.query(finish);
              expect(await attempt).toEqual(
                finish === "COMMIT" ? success("booking", true) : success("twin"),
              );
              await twin.query("COMMIT");
              for (const table of [
                "bookings",
                "allocations",
                "attendees",
                "booking_events",
                "idempotency_keys",
              ]) {
                expect(
                  (await observer.query(`SELECT count(*)::int AS count FROM ${s}.${table}`)).rows,
                ).toEqual([{ count: 1 }]);
              }
            } finally {
              await first.query("ROLLBACK");
              if (attempt) await attempt.catch(() => {});
              await twin.query("ROLLBACK");
            }
          });
        });
      } finally {
        await observer.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      }
    });
  },
);
