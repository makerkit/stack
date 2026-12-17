import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import type { Client } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { encodeCommand } from "../../src/internal/command-codec.ts";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Create";
const s = quoteSchemaName(schema);
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
type Create = Extract<BookingCommand, { type: "booking.create" }>;

function create(id = "booking", tenantId = "a"): Create {
  return {
    type: "booking.create",
    tenantId,
    idempotency: null,
    booking: {
      id,
      tenantId,
      bookingTypeId: "bt",
      status: "confirmed",
      startsAt: at,
      endsAt: end,
      version: 7,
      metadata: { custom: [true, null, 42] },
      cancellation: null,
      createdAt: "2026-02-01T08:00:00.000Z",
      updatedAt: "2026-02-02T08:00:00.000Z",
      allocations: [
        {
          resourceId: "r",
          startsAt: at,
          endsAt: end,
          blockedStartsAt: at,
          blockedEndsAt: end,
        },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: "Asia/Kathmandu",
          externalId: "external",
          role: null,
          metadata: { source: "test" },
        },
        {
          name: "Host",
          email: "host@example.test",
          timeZone: null,
          externalId: null,
          role: "host",
          metadata: {},
        },
      ],
    },
    event: {
      id: `${id}:event`,
      tenantId,
      bookingId: id,
      type: "created",
      at: "2026-02-02T08:00:00.000Z",
      payload: { v: 1, custom: ["preserved"] },
    },
  };
}

async function withCandidate(run: (client: Client) => Promise<void>): Promise<void> {
  await withClient(await getWorkerDatabaseUrl(inject), async (client) => {
    await installCommandCandidate(client, schema);
    await client.query("BEGIN");
    try {
      // Same identifiers in both tenants exercise composite FKs and exclusion scope.
      await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
        SELECT tenant, resource, 'person', 'Host'
        FROM unnest(ARRAY['a', 'b']) tenant CROSS JOIN unnest(ARRAY['r', 'z']) resource`);
      await client.query(`INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes)
        VALUES ('a', 'bt', 'Visit', 30), ('b', 'bt', 'Visit', 30)`);
      await run(client);
    } finally {
      await client.query("ROLLBACK");
      await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
}

async function execute(client: Client, command: Create): Promise<CommandResult | undefined> {
  const result = await client.query<{ result: CommandResult }>(
    `SELECT ${s}.execute_command($1::jsonb) AS result`,
    [encodeCommand(command)],
  );
  return result.rows[0]?.result;
}

async function commandRows(client: Client): Promise<unknown> {
  const result = await client.query(`SELECT
    (SELECT count(*)::int FROM ${s}.bookings) AS bookings,
    (SELECT count(*)::int FROM ${s}.allocations) AS allocations,
    (SELECT count(*)::int FROM ${s}.attendees) AS attendees,
    (SELECT count(*)::int FROM ${s}.booking_events) AS events,
    (SELECT count(*)::int FROM ${s}.idempotency_keys) AS claims`);
  return result.rows;
}

function success(id: string): CommandResult {
  return { ok: true, replayed: false, bookingId: id, affected: 1 };
}

function range(command: Create, startsAt: string, endsAt: string): Create {
  return {
    ...command,
    booking: {
      ...command.booking,
      startsAt,
      endsAt,
      allocations: command.booking.allocations.map((allocation) => ({
        ...allocation,
        startsAt,
        endsAt,
        blockedStartsAt: startsAt,
        blockedEndsAt: endsAt,
      })),
    },
  };
}

// ADR-0003/0015; I1–I4, R1/R3/R5. SQL persists supplied domain data, without availability policy.
describe("atomic non-idempotent booking.create", () => {
  it("persists supplied booking, child identities, DEC004 roles and event payload exactly", async () => {
    await withCandidate(async (client) => {
      const command = create('booking:with,"delimiters');
      expect(await execute(client, command)).toEqual(success(command.booking.id));
      const booking = await client.query(`SELECT id, tenant_id, booking_type_id, status, version,
        metadata, cancelled_at, cancellation_reason,
        starts_at = '${at}'::timestamptz AS starts_match,
        ends_at = '${end}'::timestamptz AS ends_match,
        created_at = '2026-02-01T08:00:00.000Z'::timestamptz AS created_match,
        updated_at = '2026-02-02T08:00:00.000Z'::timestamptz AS updated_match
        FROM ${s}.bookings WHERE tenant_id = 'a'`);
      expect(booking.rows).toEqual([
        {
          id: command.booking.id,
          tenant_id: "a",
          booking_type_id: "bt",
          status: "confirmed",
          version: 7,
          metadata: command.booking.metadata,
          cancelled_at: null,
          cancellation_reason: null,
          starts_match: true,
          ends_match: true,
          created_match: true,
          updated_match: true,
        },
      ]);
      const allocations =
        await client.query(`SELECT id::jsonb AS identity, booking_id, resource_id, blocking,
        starts_at = '${at}'::timestamptz AS starts_match,
        ends_at = '${end}'::timestamptz AS ends_match,
        blocked_starts_at = '${at}'::timestamptz AS blocked_starts_match,
        blocked_ends_at = '${end}'::timestamptz AS blocked_ends_match
        FROM ${s}.allocations WHERE tenant_id = 'a'`);
      expect(allocations.rows).toEqual([
        {
          identity: [command.booking.id, "allocation", "r"],
          booking_id: command.booking.id,
          resource_id: "r",
          blocking: true,
          starts_match: true,
          ends_match: true,
          blocked_starts_match: true,
          blocked_ends_match: true,
        },
      ]);
      const attendees = await client.query(`SELECT id::jsonb AS identity, name, email,
        time_zone AS "timeZone", external_id AS "externalId", role, metadata
        FROM ${s}.attendees WHERE tenant_id = 'a' ORDER BY id`);
      expect(attendees.rows).toEqual(
        command.booking.attendees.map((attendee, ordinal) => ({
          ...attendee,
          identity: [command.booking.id, "attendee", ordinal],
          role: attendee.role ?? "attendee",
        })),
      );
      const events = await client.query(`SELECT id, booking_id, type, payload,
        occurred_at = '2026-02-02T08:00:00.000Z'::timestamptz AS at_match
        FROM ${s}.booking_events WHERE tenant_id = 'a'`);
      expect(events.rows).toEqual([
        {
          id: command.event.id,
          booking_id: command.booking.id,
          type: command.event.type,
          payload: command.event.payload,
          at_match: true,
        },
      ]);
    });
  });

  it("C39/D7: overlapping unequal ranges conflict and roll back the whole loser", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, create())).toEqual(success("booking"));
      const before = await commandRows(client);
      const loser = range(create("loser"), "2026-02-10T09:15:00.000Z", "2026-02-10T09:45:00.000Z");
      // An earlier allocation to a free resource must also be rolled back.
      loser.booking.allocations.push({ ...loser.booking.allocations[0]!, resourceId: "0-free" });
      await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
        VALUES ('a', '0-free', 'room', 'Free')`);
      expect(await execute(client, loser)).toEqual({ ok: false, reason: "conflict" });
      expect(await commandRows(client)).toEqual(before);
      // The caller can still write and the same slot remains available in another tenant.
      expect(await execute(client, create("booking", "b"))).toEqual(success("booking"));
    });
  });

  it("C37/D5: [start,end) adjacency succeeds on both sides", async () => {
    await withCandidate(async (client) => {
      expect(await execute(client, create())).toEqual(success("booking"));
      for (const [id, start, finish] of [
        ["before", "2026-02-10T08:30:00.000Z", at],
        ["after", end, "2026-02-10T10:00:00.000Z"],
      ] as const) {
        expect(await execute(client, range(create(id), start, finish))).toEqual(success(id));
      }
    });
  });

  it.each([
    ["C30 buffer before", "2026-02-10T08:45:00.000Z", "2026-02-10T08:50:00.000Z"],
    ["C31 buffer after", "2026-02-10T09:40:00.000Z", "2026-02-10T09:45:00.000Z"],
    ["blocked range containing booking", "2026-02-10T08:00:00.000Z", "2026-02-10T11:00:00.000Z"],
  ])("%s excludes booked-disjoint overlaps using stored buffers", async (_name, start, finish) => {
    await withCandidate(async (client) => {
      const command = create();
      command.booking.allocations[0]!.blockedStartsAt = "2026-02-10T08:45:00.000Z";
      command.booking.allocations[0]!.blockedEndsAt = "2026-02-10T09:45:00.000Z";
      expect(await execute(client, command)).toEqual(success("booking"));
      const before = await commandRows(client);
      expect(await execute(client, range(create("overlap"), start, finish))).toEqual({
        ok: false,
        reason: "conflict",
      });
      expect(await commandRows(client)).toEqual(before);
      expect(
        await execute(
          client,
          range(create("adjacent-buffer"), "2026-02-10T09:45:00.000Z", "2026-02-10T10:00:00.000Z"),
        ),
      ).toEqual(success("adjacent-buffer"));
    });
  });

  it.each(["held", "pending", "confirmed", "cancelled", "rejected", "expired"] as const)(
    "I4: derives blocking from %s and preserves cancellation",
    async (status) => {
      await withCandidate(async (client) => {
        const command = create();
        command.booking.status = status;
        if (status === "cancelled") command.booking.cancellation = { at, reason: "Changed plans" };
        expect(await execute(client, command)).toEqual(success("booking"));
        const blocking = ["held", "pending", "confirmed"].includes(status);
        expect(
          (await client.query(`SELECT blocking FROM ${s}.allocations WHERE tenant_id = 'a'`)).rows,
        ).toEqual([{ blocking }]);
        expect(await execute(client, create("overlap"))).toEqual(
          blocking ? { ok: false, reason: "conflict" } : success("overlap"),
        );
        if (status === "cancelled") {
          expect(
            (
              await client.query(`SELECT cancelled_at = '${at}'::timestamptz AS at_match,
                cancellation_reason FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'booking'`)
            ).rows,
          ).toEqual([{ at_match: true, cancellation_reason: "Changed plans" }]);
        }
      });
    },
  );

  it("takes all resource locks before writes and inserts allocations in C order", async () => {
    await withCandidate(async (client) => {
      await client.query(`CREATE TABLE ${s}.allocation_order (ordinal serial, resource_id text);
        CREATE FUNCTION ${s}.assert_create_locks() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM (SELECT hashtextextended(jsonb_build_array('a', resource)::text, 0) AS key
              FROM unnest(ARRAY['r', 'z']) resource) expected
            WHERE NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_locks held
              WHERE held.pid = pg_backend_pid() AND held.locktype = 'advisory'
                AND held.granted AND held.objsubid = 1
                AND held.classid::bigint = ((expected.key >> 32) & 4294967295)
                AND held.objid::bigint = (expected.key & 4294967295)
            )
          ) THEN RAISE EXCEPTION 'missing_resource_lock'; END IF;
          RETURN NEW;
        END $body$;
        CREATE TRIGGER assert_create_locks BEFORE INSERT ON ${s}.bookings
          FOR EACH ROW EXECUTE FUNCTION ${s}.assert_create_locks();
        CREATE FUNCTION ${s}.record_allocation_order() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN
          INSERT INTO ${s}.allocation_order (resource_id) VALUES (NEW.resource_id);
          RETURN NEW;
        END $body$;
        CREATE TRIGGER record_allocation_order AFTER INSERT ON ${s}.allocations
          FOR EACH ROW EXECUTE FUNCTION ${s}.record_allocation_order()`);
      const command = create();
      command.booking.allocations.unshift({ ...command.booking.allocations[0]!, resourceId: "z" });
      expect(await execute(client, command)).toEqual(success("booking"));
      expect(
        (await client.query(`SELECT resource_id FROM ${s}.allocation_order ORDER BY ordinal`)).rows,
      ).toEqual([{ resource_id: "r" }, { resource_id: "z" }]);
    });
  });

  it.each(["attendees", "booking_events"])(
    "R3: an injected late %s failure leaves no command rows and preserves caller writes",
    async (table) => {
      await withCandidate(async (client) => {
        await client.query(`CREATE FUNCTION ${s}.fail_late() RETURNS trigger LANGUAGE plpgsql AS $body$
          BEGIN RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'injected_late_failure'; END $body$;
          CREATE TRIGGER fail_late BEFORE INSERT ON ${s}.${table}
            FOR EACH ROW EXECUTE FUNCTION ${s}.fail_late()`);
        await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
          VALUES ('a', 'caller', 'person', 'Caller')`);
        const before = await commandRows(client);
        await client.query("SAVEPOINT caller_command");
        await expect(execute(client, create())).rejects.toMatchObject({
          code: "P0001",
          message: "injected_late_failure",
        });
        await client.query("ROLLBACK TO SAVEPOINT caller_command");
        await client.query("RELEASE SAVEPOINT caller_command");
        expect(await commandRows(client)).toEqual(before);
        expect(
          (
            await client.query(`UPDATE ${s}.resources SET name = 'Still usable'
            WHERE tenant_id = 'a' AND id = 'caller' RETURNING id`)
          ).rows,
        ).toEqual([{ id: "caller" }]);
      });
    },
  );

  it("rejects invalid attendee fields before writing any command rows", async () => {
    await withCandidate(async (client) => {
      const command = create();
      const attendee = command.booking.attendees[0]!;
      const before = await commandRows(client);
      for (const invalid of [
        null,
        { ...attendee, name: null },
        { ...attendee, email: null },
        { ...attendee, timeZone: 1 },
        { ...attendee, externalId: false },
        { ...attendee, role: [] },
        { ...attendee, role: undefined },
        { ...attendee, metadata: null },
      ]) {
        await client.query("SAVEPOINT invalid_attendee");
        await expect(
          client.query(`SELECT ${s}.execute_command($1::jsonb)`, [
            JSON.stringify({
              ...command,
              v: 1,
              booking: { ...command.booking, attendees: [attendee, invalid] },
            }),
          ]),
        ).rejects.toMatchObject({ code: "22023", message: "command_invalid" });
        await client.query("ROLLBACK TO SAVEPOINT invalid_attendee");
        await client.query("RELEASE SAVEPOINT invalid_attendee");
        expect(await commandRows(client)).toEqual(before);
      }
    });
  });

  it.each(["bookingType", "resource"] as const)(
    "R5: rejects a %s reference present only in another tenant atomically",
    async (reference) => {
      await withCandidate(async (client) => {
        await client.query(`INSERT INTO ${s}.resources (tenant_id, id, kind, name)
          VALUES ('b', 'foreign', 'room', 'Other tenant');
          INSERT INTO ${s}.booking_types (tenant_id, id, name, duration_minutes)
          VALUES ('b', 'foreign', 'Other tenant', 30)`);
        const command = create();
        if (reference === "bookingType") command.booking.bookingTypeId = "foreign";
        else command.booking.allocations[0]!.resourceId = "foreign";
        const before = await commandRows(client);
        await client.query("SAVEPOINT foreign_reference");
        await expect(execute(client, command)).rejects.toMatchObject({ code: "23503" });
        await client.query("ROLLBACK TO SAVEPOINT foreign_reference");
        await client.query("RELEASE SAVEPOINT foreign_reference");
        expect(await commandRows(client)).toEqual(before);
      });
    },
  );

  // Keyed (idempotent) creates are covered by command-idempotency.test.ts (US005).
});

it("rejects a round-robin award with a non-confirmed booking status before advancing the cursor", async () => {
  await withCandidate(async (client) => {
    await client.query(
      `UPDATE ${s}.booking_types SET assignment_strategy = 'round-robin' WHERE tenant_id = 'a'`,
    );
    await client.query(`INSERT INTO ${s}.booking_type_assignments (tenant_id, booking_type_id, resource_id)
      VALUES ('a', 'bt', 'r')`);
    const candidate = create();
    candidate.booking.status = "expired";
    await client.query("SAVEPOINT invalid_award");
    await expect(
      client.query(`SELECT ${s}.execute_command($1::jsonb)`, [
        { ...candidate, v: 2, type: "booking.createRoundRobin", expectedBookingTypeVersion: 1 },
      ]),
    ).rejects.toMatchObject({ code: "22023" });
    await client.query("ROLLBACK TO SAVEPOINT invalid_award");
    expect(
      (
        await client.query(
          `SELECT last_awarded_resource_id FROM ${s}.booking_types WHERE tenant_id = 'a'`,
        )
      ).rows,
    ).toEqual([{ last_awarded_resource_id: null }]);
  });
});

it("stale repeatable-read sessions cannot admit a second full-capacity booking", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (writer) => {
    await installCommandCandidate(writer, schema);
    try {
      await writer.query(`INSERT INTO ${s}.resources (tenant_id,id,name,kind,capacity)
        VALUES ('a','r','Shared room','room',2)`);
      await writer.query(`INSERT INTO ${s}.booking_types (tenant_id,id,name,duration_minutes)
        VALUES ('a','bt','Class',30)`);
      const bookBothSeats = (id: string) => {
        const command = create(id);
        command.booking.allocations[0]!.seats = 2;
        return { ...command, v: 3 };
      };
      const sql = `SELECT ${s}.execute_command($1::jsonb) AS result`;
      await withClient(url, async (stale) => {
        await stale.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        try {
          await stale.query(`SELECT capacity FROM ${s}.resources WHERE id='r'`);
          expect((await writer.query(sql, [bookBothSeats("first")])).rows[0]?.result.ok).toBe(true);
          await expect(stale.query(sql, [bookBothSeats("second")])).rejects.toMatchObject({
            code: "40001",
          });
        } finally {
          await stale.query("ROLLBACK");
        }
      });
      expect(
        (await writer.query(`SELECT seats, capacity_mode, blocking FROM ${s}.allocations`)).rows,
      ).toEqual([{ seats: 2, capacity_mode: "shared", blocking: false }]);
    } finally {
      await writer.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
});

it.each(["REPEATABLE READ", "SERIALIZABLE"] as const)(
  "a %s session cannot spend a daily quota from a stale snapshot on another resource",
  async (isolation) => {
    const url = await getWorkerDatabaseUrl(inject);
    await withClient(url, async (writer) => {
      await installCommandCandidate(writer, schema);
      try {
        await writer.query(`INSERT INTO ${s}.resources (tenant_id,id,name,kind)
        VALUES ('a','r','First','person'), ('a','z','Second','person')`);
        await writer.query(`INSERT INTO ${s}.booking_types (tenant_id,id,name,duration_minutes,per_day_limit)
        VALUES ('a','bt','Visit',30,1)`);
        const other = create("second");
        other.booking.allocations[0]!.resourceId = "z";
        await withClient(url, async (stale) => {
          await stale.query(`BEGIN ISOLATION LEVEL ${isolation}`);
          try {
            await stale.query(`SELECT per_day_limit FROM ${s}.booking_types WHERE id='bt'`);
            expect((await execute(writer, create("first")))?.ok).toBe(true);
            await expect(execute(stale, other)).rejects.toMatchObject({ code: "40001" });
          } finally {
            await stale.query("ROLLBACK");
          }
        });
        expect(await execute(writer, other)).toEqual({
          ok: false,
          reason: "booking_limit_reached",
        });
        expect((await writer.query(`SELECT id FROM ${s}.bookings`)).rows).toEqual([
          { id: "first" },
        ]);
      } finally {
        await writer.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      }
    });
  },
);

it("uses UTC week boundaries even in a PostgreSQL session still on Sunday", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (database) => {
    await installCommandCandidate(database, schema);
    try {
      await database.query("SET TIME ZONE 'America/Los_Angeles'");
      await database.query(`INSERT INTO ${s}.resources (tenant_id,id,name,kind)
        VALUES ('a','r','Room','room')`);
      await database.query(`INSERT INTO ${s}.booking_types
        (tenant_id,id,name,duration_minutes,per_week_limit) VALUES ('a','bt','Visit',30,1)`);

      const window = (id: string, startsAt: string, endsAt: string) => {
        const command = create(id);
        command.booking.startsAt = startsAt;
        command.booking.endsAt = endsAt;
        command.booking.allocations = [
          {
            resourceId: "r",
            startsAt,
            endsAt,
            blockedStartsAt: startsAt,
            blockedEndsAt: endsAt,
          },
        ];
        return command;
      };
      expect(
        (
          await execute(
            database,
            window("sunday", "2026-02-15T23:30:00.000Z", "2026-02-16T00:00:00.000Z"),
          )
        )?.ok,
      ).toBe(true);
      expect(
        (
          await execute(
            database,
            window("monday", "2026-02-16T00:00:00.000Z", "2026-02-16T00:30:00.000Z"),
          )
        )?.ok,
      ).toBe(true);
      await expect(
        execute(database, window("full", "2026-02-16T01:00:00.000Z", "2026-02-16T01:30:00.000Z")),
      ).resolves.toEqual({ ok: false, reason: "booking_limit_reached" });
    } finally {
      await database.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
    }
  });
});

it("requires v5 for series membership and a matching tenant-local anchor for every sibling", async () => {
  await withCandidate(async (client) => {
    async function submit(
      id: string,
      tenantId: string,
      member: Record<string, unknown>,
      v: number,
    ) {
      const command = create(id, tenantId);
      const wire = { ...command, booking: { ...command.booking, ...member }, v };
      return (
        await client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
          JSON.stringify(wire),
        ])
      ).rows[0]?.result;
    }
    async function invalid(id: string, tenant: string, member: Record<string, unknown>, v: number) {
      await client.query("SAVEPOINT rejected_member");
      await expect(submit(id, tenant, member, v)).rejects.toMatchObject({ code: "22023" });
      await client.query("ROLLBACK TO SAVEPOINT rejected_member");
      await client.query("RELEASE SAVEPOINT rejected_member");
    }
    await invalid("anchor", "a", { seriesId: "anchor", seriesIndex: 0 }, 1);
    await invalid("anchor", "a", { seriesId: "other", seriesIndex: 0 }, 5);
    await invalid("anchor", "a", { seriesId: "anchor" }, 5);
    await invalid("anchor", "a", { seriesId: "other", seriesIndex: 52 }, 5);
    await invalid("anchor", "a", {}, 5);
    await invalid("member", "b", { seriesId: "anchor", seriesIndex: 1 }, 5);
    expect(await submit("anchor", "a", { seriesId: "anchor", seriesIndex: 0 }, 5)).toEqual(
      success("anchor"),
    );
    await invalid("member", "b", { seriesId: "anchor", seriesIndex: 1 }, 5);
    expect(await commandRows(client)).toEqual([
      { bookings: 1, allocations: 1, attendees: 2, events: 1, claims: 0 },
    ]);
  });
});

it("stages series events without delaying another event for the same tenant", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withCandidate(async (series) => {
    await series.query("SET LOCAL booking.defer_series_events = 'on'");
    const command = create("anchor");
    const wire = {
      ...command,
      booking: { ...command.booking, seriesId: "anchor", seriesIndex: 0 },
      v: 5,
    };
    expect(
      (
        await series.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
          JSON.stringify(wire),
        ])
      ).rows[0]?.result,
    ).toEqual(success("anchor"));
    await withClient(url, async (other) => {
      await other.query("SET lock_timeout = '250ms'");
      await expect(
        other.query(`INSERT INTO ${s}.booking_events
        (tenant_id, id, booking_id, sequence, type, payload)
        VALUES ('a', 'ordinary-event', 'ordinary', 1, 'created', '{}')`),
      ).resolves.toMatchObject({
        rowCount: 1,
      });
      expect(
        (await other.query(`SELECT id FROM ${s}.booking_events ORDER BY outbox_position`)).rows,
      ).toEqual([{ id: "ordinary-event" }]);
    });
    await series.query("COMMIT");
    expect(
      (await series.query(`SELECT id FROM ${s}.booking_events ORDER BY outbox_position`)).rows,
    ).toEqual([{ id: "ordinary-event" }, { id: "anchor:event" }]);
    expect((await series.query(`SELECT id FROM ${s}.booking_events_pending`)).rows).toEqual([]);
  });
});

it("uses storage time for held admissions, confirmation and expiry and preserves the deadline", async () => {
  await withCandidate(async (client) => {
    const startsAt = "2070-02-10T09:00:00.000Z";
    const endsAt = "2070-02-10T09:30:00.000Z";
    async function raw(command: object) {
      return (
        await client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
          JSON.stringify(command),
        ])
      ).rows[0]?.result;
    }
    function hold(id: string, tenantId: string) {
      const command = range(create(id, tenantId), startsAt, endsAt);
      return {
        ...command,
        v: 6,
        holdTtlMinutes: 15,
        booking: { ...command.booking, status: "held" },
      };
    }
    function action(id: string, tenantId: string, kind: "confirm" | "expire", expectedVersion = 7) {
      const status = kind === "confirm" ? "confirmed" : "expired";
      return {
        type: "booking.setStatus",
        tenantId,
        v: 6,
        bookingId: id,
        expectedVersion,
        holdAction: kind,
        status,
        blocking: kind === "confirm",
        cancellation: null,
        idempotency: null,
        event: { ...create(id, tenantId).event, id: id + kind, type: status },
      };
    }
    const deadline = async (id: string) =>
      (
        await client.query(
          `SELECT hold_expires_at::text AS deadline FROM ${s}.bookings WHERE id=$1`,
          [id],
        )
      ).rows[0]?.deadline;
    const a = hold("first", "a");
    const before = (await client.query("SELECT clock_timestamp() AS now")).rows[0]?.now as Date;
    expect(await raw(a)).toEqual(success("first"));
    const original = await deadline("first");
    expect(Date.parse(original)).toBeGreaterThanOrEqual(before.getTime() + 15 * 60_000);
    expect(await raw(action("first", "a", "expire"))).toEqual({
      ok: false,
      reason: "hold_not_due",
    });
    expect(await raw(action("first", "a", "confirm"))).toEqual(success("first"));
    expect(await deadline("first")).toBe(original);
    expect(await raw(action("first", "a", "expire", 8))).toEqual({
      ok: false,
      reason: "hold_invalid_state",
    });

    expect(await raw(hold("second", "b"))).toEqual(success("second"));
    await client.query(
      `UPDATE ${s}.bookings SET hold_expires_at=date_trunc('milliseconds',clock_timestamp()) WHERE id='second'`,
    );
    expect(await raw(action("second", "b", "confirm"))).toEqual({
      ok: false,
      reason: "hold_expired",
    });
    const bypass = {
      ...action("second", "b", "confirm"),
      v: 1,
      holdAction: undefined,
      event: { ...create("second", "b").event, id: "bypass", type: "created" },
    };
    expect(await raw(bypass)).toEqual({ ok: false, reason: "hold_invalid_state" });
    expect(await raw(action("second", "b", "expire"))).toEqual(success("second"));
    expect(
      (await client.query(`SELECT blocking FROM ${s}.allocations WHERE booking_id='second'`)).rows,
    ).toEqual([{ blocking: false }]);
    expect(
      (
        await client.query(
          `SELECT type FROM ${s}.booking_events WHERE booking_id='second' ORDER BY sequence`,
        )
      ).rows,
    ).toEqual([{ type: "created" }, { type: "expired" }]);
  });
});

it("a confirmation waiting for its row lock rechecks the deadline using the current storage clock", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withCandidate(async (locker) => {
    const command = range(create("timed"), "2070-02-10T09:00:00.000Z", "2070-02-10T09:30:00.000Z");
    const query = `SELECT ${s}.execute_command($1::jsonb) AS result`;
    const held = {
      ...command,
      v: 6,
      holdTtlMinutes: 10,
      booking: { ...command.booking, status: "held" },
    };
    expect((await locker.query(query, [JSON.stringify(held)])).rows[0]?.result).toEqual(
      success("timed"),
    );
    await locker.query("COMMIT");
    await locker.query("BEGIN");
    await locker.query(`SELECT id FROM ${s}.bookings WHERE id='timed' FOR UPDATE`);
    await withClient(url, async (waiter) => {
      const pid = (await waiter.query("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
      const confirm = {
        type: "booking.setStatus",
        v: 6,
        tenantId: "a",
        bookingId: "timed",
        expectedVersion: 7,
        holdAction: "confirm",
        status: "confirmed",
        blocking: true,
        cancellation: null,
        idempotency: null,
        event: { ...command.event, id: "confirmation", type: "confirmed" },
      };
      const pending = waiter.query(query, [JSON.stringify(confirm)]);
      void pending.catch(() => {});
      try {
        await expect
          .poll(
            async () =>
              (await locker.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting", [pid]))
                .rows[0]?.waiting,
          )
          .toBe(true);
        // The stored deadline is now later than the start of the waiting statement.
        await locker.query(
          `UPDATE ${s}.bookings SET hold_expires_at=date_trunc('milliseconds',clock_timestamp()) WHERE id='timed'`,
        );
        await locker.query("COMMIT");
        expect((await pending).rows[0]?.result).toEqual({ ok: false, reason: "hold_expired" });
      } finally {
        await locker.query("ROLLBACK");
        await pending.catch(() => {});
      }
    });
    await locker.query("BEGIN");
    expect((await locker.query(`SELECT status FROM ${s}.bookings WHERE id='timed'`)).rows).toEqual([
      { status: "held" },
    ]);
  });
});

it("caps a short-notice hold at its start and refuses forged or legacy-wire deadlines", async () => {
  await withCandidate(async (client) => {
    const now = (await client.query("SELECT clock_timestamp() AS now")).rows[0]?.now as Date;
    const startsAt = new Date(now.getTime() + 120_000).toISOString();
    const endsAt = new Date(now.getTime() + 300_000).toISOString();
    const command = range(create("capped"), startsAt, endsAt);
    const booking = { ...command.booking, status: "held" };
    const held = { ...command, v: 6, holdTtlMinutes: 1440, booking };
    const query = `SELECT ${s}.execute_command($1::jsonb) AS result`;
    for (const invalid of [
      { ...held, v: 1 },
      { ...held, holdTtlMinutes: 0 },
      { ...held, holdTtlMinutes: 1441 },
      { ...held, holdTtlMinutes: 1.5 },
      { ...held, booking: { ...booking, holdExpiresAt: endsAt } },
      { ...held, booking: { ...booking, seriesId: booking.id, seriesIndex: 0 } },
      { ...held, holdAction: "confirm" },
    ]) {
      await client.query("SAVEPOINT malformed_hold");
      await expect(client.query(query, [JSON.stringify(invalid)])).rejects.toMatchObject({
        code: "22023",
      });
      await client.query("ROLLBACK TO SAVEPOINT malformed_hold");
      await client.query("RELEASE SAVEPOINT malformed_hold");
    }
    expect((await client.query(query, [JSON.stringify(held)])).rows[0]?.result).toEqual(
      success("capped"),
    );
    expect(
      (await client.query(`SELECT hold_expires_at=starts_at AS capped FROM ${s}.bookings`)).rows,
    ).toEqual([{ capped: true }]);
  });
});

it("guards manual approval against legacy creates, raw bypass, policy edits and stale versions", async () => {
  await withCandidate(async (client) => {
    const source = range(create("case"), "2070-02-10T09:00:00.000Z", "2070-02-10T09:30:00.000Z");
    const call = async (command: object) =>
      (
        await client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
          JSON.stringify(command),
        ])
      ).rows[0]?.result;
    const managed = {
      ...source,
      v: 7,
      requestApproval: true,
      booking: { ...source.booking, status: "pending" },
    };
    function decide(action: "approve" | "reject", version: number) {
      return {
        v: 7,
        type: "booking.setStatus",
        tenantId: "a",
        bookingId: "case",
        expectedVersion: version,
        idempotency: null,
        approvalAction: action,
        status: action === "approve" ? "confirmed" : "rejected",
        blocking: action === "approve",
        cancellation: null,
        event: {
          ...source.event,
          id: "decision-" + action,
          type: action === "approve" ? "approved" : "rejected",
        },
      };
    }
    expect(await call(managed)).toEqual({ ok: false, reason: "approval_policy_changed" });
    await client.query(
      `UPDATE ${s}.booking_types SET requires_confirmation=true WHERE tenant_id='a'`,
    );
    expect(await call({ ...source, v: 1 })).toEqual({
      ok: false,
      reason: "approval_policy_changed",
    });
    expect(
      await call({
        ...source,
        v: 6,
        holdTtlMinutes: 5,
        booking: { ...source.booking, status: "held" },
      }),
    ).toEqual({ ok: false, reason: "approval_hold_unsupported" });
    expect(await call(managed)).toEqual(success("case"));
    expect(
      (await client.query(`SELECT approval_required, status FROM ${s}.bookings WHERE id='case'`))
        .rows,
    ).toEqual([{ approval_required: true, status: "pending" }]);
    expect(
      (await client.query(`SELECT blocking FROM ${s}.allocations WHERE booking_id='case'`)).rows,
    ).toEqual([{ blocking: true }]);
    await client.query(
      `UPDATE ${s}.booking_types SET requires_confirmation=false WHERE tenant_id='a'`,
    );
    const approve = decide("approve", 7);
    const bypass = {
      ...approve,
      v: 1,
      approvalAction: undefined,
      event: { ...approve.event, type: "created" },
    };
    expect(await call(bypass)).toEqual({ ok: false, reason: "approval_invalid_state" });
    expect(await call({ ...approve, expectedVersion: 6 })).toEqual({
      ok: false,
      reason: "version_mismatch",
    });
    expect(await call(approve)).toEqual(success("case"));
    expect(await call(decide("reject", 8))).toEqual({
      ok: false,
      reason: "approval_invalid_state",
    });
    expect(
      (await client.query(`SELECT type FROM ${s}.booking_events ORDER BY outbox_position`)).rows,
    ).toEqual([{ type: "created" }, { type: "approved" }]);
  });
});

it("refuses late approval using storage time and allows rejection to release the expired appointment", async () => {
  await withCandidate(async (client) => {
    const source = range(create("past"), "2001-01-01T09:00:00.000Z", "2001-01-01T09:30:00.000Z");
    const call = async (command: object) =>
      (
        await client.query(`SELECT ${s}.execute_command($1::jsonb) AS result`, [
          JSON.stringify(command),
        ])
      ).rows[0]?.result;
    await client.query(
      `UPDATE ${s}.booking_types SET requires_confirmation=true WHERE tenant_id='a'`,
    );
    const request = {
      ...source,
      v: 7,
      requestApproval: true,
      booking: { ...source.booking, status: "pending" },
    };
    const before = await commandRows(client);
    expect(await call(request)).toEqual({ ok: false, reason: "approval_expired" });
    expect(await commandRows(client)).toEqual(before);
    // Admit before the start, then let database time govern the subsequent decision.
    expect(await call({ ...request, v: 10, now: "2001-01-01T08:59:59.999Z" })).toEqual(
      success("past"),
    );
    const approve = {
      type: "booking.setStatus",
      v: 7,
      approvalAction: "approve",
      tenantId: "a",
      bookingId: "past",
      expectedVersion: 7,
      status: "confirmed",
      blocking: true,
      cancellation: null,
      idempotency: null,
      event: { ...source.event, id: "dec", at: "1999-01-01T00:00:00Z", type: "approved" },
    };
    expect(await call(approve)).toEqual({ ok: false, reason: "approval_expired" });
    expect(
      await call({
        ...approve,
        approvalAction: "reject",
        status: "rejected",
        blocking: false,
        event: { ...approve.event, type: "rejected" },
      }),
    ).toEqual(success("past"));
    expect(
      (await client.query(`SELECT blocking FROM ${s}.allocations WHERE booking_id='past'`)).rows,
    ).toEqual([{ blocking: false }]);
    expect(await call({ ...approve, expectedVersion: 8 })).toEqual({
      ok: false,
      reason: "approval_invalid_state",
    });
  });
});

it("serializes opposing reviewer decisions and writes exactly one decision event", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withCandidate(async (first) => {
    const source = range(create("race"), "2070-02-10T09:00:00.000Z", "2070-02-10T09:30:00.000Z");
    const query = `SELECT ${s}.execute_command($1::jsonb) AS result`;
    await first.query(
      `UPDATE ${s}.booking_types SET requires_confirmation=true WHERE tenant_id='a'`,
    );
    const createRequest = {
      ...source,
      v: 7,
      requestApproval: true,
      booking: { ...source.booking, status: "pending" },
    };
    expect((await first.query(query, [JSON.stringify(createRequest)])).rows[0]?.result).toEqual(
      success("race"),
    );
    await first.query("COMMIT");
    const approval = {
      type: "booking.setStatus",
      v: 7,
      approvalAction: "approve",
      tenantId: "a",
      bookingId: "race",
      expectedVersion: 7,
      status: "confirmed",
      blocking: true,
      cancellation: null,
      idempotency: null,
      event: { ...source.event, id: "decision-a", type: "approved" },
    };
    const rejection = {
      ...approval,
      approvalAction: "reject",
      status: "rejected",
      blocking: false,
      event: { ...approval.event, id: "decision-r", type: "rejected" },
    };
    await withClient(url, async (second) => {
      const pid = (await second.query("SELECT pg_backend_pid() AS id")).rows[0]?.id;
      await first.query("BEGIN");
      const approved = await first.query(query, [JSON.stringify(approval)]);
      expect(approved.rows[0]?.result).toEqual(success("race"));
      const contender = second.query(query, [JSON.stringify(rejection)]);
      void contender.catch(() => {});
      try {
        await expect
          .poll(
            async () =>
              (await first.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting", [pid]))
                .rows[0]?.waiting,
          )
          .toBe(true);
        await first.query("COMMIT");
        expect((await contender).rows[0]?.result).toEqual({
          ok: false,
          reason: "version_mismatch",
        });
      } finally {
        await first.query("ROLLBACK");
        await contender.catch(() => {});
      }
    });
    await first.query("BEGIN");
    expect(
      (await first.query(`SELECT type FROM ${s}.booking_events ORDER BY outbox_position`)).rows,
    ).toEqual([{ type: "created" }, { type: "approved" }]);
  });
});
