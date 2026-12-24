import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { createBooking } from "@makerkit/booking";
import type { Booking, BookingClient, BookingType, Resource, Schedule } from "@makerkit/booking";
import { postgresAdapter } from "@makerkit/booking-postgres";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { migrate } from "../helpers/session.ts";
import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import type { PoolClient } from "pg";
import { describe, expect, inject, it, vi } from "vite-plus/test";

const schema = "Services_Invariants";
// Claims expire on database wall time, independently of the service clock (DEC027).
// This fixed future clock keeps the fixture's 24-hour claims active on the CI matrix.
const now = "2099-01-01T00:00:00.000Z";
const startsAt = "2099-01-02T09:00:00.000Z";
const destination = "2099-01-02T09:15:00.000Z";
const candidate = { bookingTypeId: "visit", startsAt };
type Client = BookingClient<SqlExecutor>;

function makeClient(pool: Pool, tenantId: string) {
  const adapter = postgresAdapter(fromPg(pool), { schema });
  const client = createBooking({ adapter, clock: { now: () => new Date(now) } }).forTenant(
    tenantId,
  );
  return { adapter, client };
}

async function configure(client: Client) {
  await client.resources.create({ id: "host", kind: "person", name: "Host" });
  await client.schedules.create({
    resourceId: "host",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    bufferAfterMinutes: 30,
    assignments: [{ resourceId: "host" }],
  });
}

async function configureTransferDestination(client: Client) {
  await client.resources.create({ id: "other", kind: "person", name: "Other crew" });
  await client.schedules.create({
    resourceId: "other",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  await client.bookingTypes.create({
    id: "other",
    name: "Other visit",
    durationMinutes: 60,
    slotIntervalMinutes: 15,
    assignments: [{ resourceId: "other" }],
  });
}

async function fixture(run: (pool: Pool) => Promise<void>) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (migrationClient) => {
    await migrate({ client: migrationClient, schema });
    const pool = new Pool({ connectionString: url, max: 21, connectionTimeoutMillis: 10_000 });
    try {
      await run(pool);
    } finally {
      await pool.end();
      await migrationClient.query('DROP SCHEMA "Services_Invariants" CASCADE');
    }
  });
}

function session(connection: PoolClient): SqlExecutor {
  return {
    async query<R>(sql: string, params: unknown[]): Promise<{ rows: R[] }> {
      const result = await connection.query(sql, params);
      return { rows: result.rows as R[] };
    },
  };
}

function barrier(participants: number) {
  let arrived = 0;
  let release = () => {};
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived++;
    if (arrived === participants) release();
    await ready;
  };
}

async function releaseConnections(connections: PoolClient[]) {
  await Promise.all(
    connections.map(async (connection) => {
      try {
        await connection.query("ROLLBACK");
      } finally {
        connection.release();
      }
    }),
  );
}

async function runRace<T>(
  pool: Pool,
  tenantId: string,
  count: number,
  operation: (client: Client, transaction: SqlExecutor, index: number) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
  const connections: PoolClient[] = [];
  const wait = barrier(count);
  try {
    const acquired = await Promise.allSettled(
      Array.from({ length: count }, async () => {
        const connection = await pool.connect();
        connections.push(connection);
        await connection.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await connection.query("SET LOCAL statement_timeout = '15s'");
        return connection;
      }),
    );
    for (const acquisition of acquired) {
      if (acquisition.status === "rejected") throw acquisition.reason;
    }
    const backends = await Promise.all(
      connections.map(async (connection) => {
        const result = await connection.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        return result.rows[0]?.pid;
      }),
    );
    expect(backends).not.toContain(undefined);
    expect(new Set(backends).size).toBe(count);

    // As in helpers/command-race.ts, keep one borrowed backend per contender.
    // Waiting at dispatch ensures every service preflight saw the same initial state.
    return await Promise.allSettled(
      connections.map(async (connection, index) => {
        const { adapter, client } = makeClient(pool, tenantId);
        const execute = adapter.execute.bind(adapter);
        const spy = vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
          await wait();
          return execute(command, options);
        });
        try {
          const value = await operation(client, session(connection), index);
          await connection.query("COMMIT");
          return value;
        } catch (error) {
          // Expected command conflicts must leave a committable transaction.
          const committed = await connection.query("COMMIT");
          expect(committed.command).toBe("COMMIT");
          throw error;
        } finally {
          spy.mockRestore();
        }
      }),
    );
  } finally {
    await releaseConnections(connections);
  }
}

function assertOneWinner<T>(results: PromiseSettledResult<T>[], code: string) {
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const losers = results.filter((result) => result.status === "rejected");
  expect(losers).toHaveLength(results.length - 1);
  for (const loser of losers) expect(loser.reason).toMatchObject({ code });
}

async function assertSingleBooking(client: Client, booking: Booking) {
  expect((await client.bookings.list({})).items).toEqual([booking]);
  expect((await client.bookings.history({ id: booking.id })).events).toHaveLength(1);
}

// Public service evidence: ADR-0003/0006/0007/0010/0011/0015/0016/0020;
// I1–I4/I7/I8, R3/R5, C39/D7/N5, D8/N6 and N7.
describe("US021 services over real PostgreSQL", () => {
  it("transfers a confirmed booking with a stable identity and rolls back a contested destination", async () => {
    await fixture(async (pool) => {
      const tenantId = "crew-transfer";
      const { client } = makeClient(pool, tenantId);
      await configure(client);
      await configureTransferDestination(client);
      const original = await client.bookings.create(candidate);
      const target = { bookingTypeId: "other", startsAt: destination };
      const input = {
        id: original.id,
        startsAt: destination,
        destinationBookingTypeId: "other",
        idempotencyKey: "transfer",
      };
      const expectedVersion = original.version;
      const preview = await client.availability.listForReschedule({
        bookingId: original.id,
        destinationBookingTypeId: "other",
        range: { from: destination, to: "2099-01-02T10:00:00.000Z" },
      });
      expect(preview.bookingVersion).toBe(expectedVersion);
      expect(preview.slots).toContainEqual({
        startsAt: destination,
        endsAt: "2099-01-02T09:45:00.000Z",
        resourceIds: ["other"],
      });

      // Commit a competing booking after a transfer's preflight and before its write.
      const { adapter, client: delayed } = makeClient(pool, tenantId);
      const execute = adapter.execute.bind(adapter);
      const spy = vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
        await client.bookings.create(target);
        return execute(command, options);
      });
      try {
        await expect(delayed.bookings.reschedule(input, { expectedVersion })).rejects.toMatchObject(
          {
            code: "SLOT_UNAVAILABLE",
          },
        );
      } finally {
        spy.mockRestore();
      }
      await expect(client.bookings.get({ id: original.id })).resolves.toEqual(original);
      await expect(client.bookings.history({ id: original.id })).resolves.toMatchObject({
        events: [{ type: "created" }],
      });
      const [blocker] = (await client.bookings.list({ bookingTypeId: "other" })).items;
      expect(blocker?.status).toBe("confirmed");
      await client.bookings.cancel({ id: blocker!.id });

      const results = await runRace(pool, tenantId, 2, (contender, transaction, index) => {
        if (index === 0) {
          return contender.bookings.create(target, { transaction });
        }
        return contender.bookings.reschedule(input, { transaction, expectedVersion });
      });
      assertOneWinner(results, "SLOT_UNAVAILABLE");
      const won = results[0];
      if (won?.status === "fulfilled") {
        await expect(client.bookings.get({ id: original.id })).resolves.toEqual(original);
        await expect(client.bookings.history({ id: original.id })).resolves.toMatchObject({
          events: [{ type: "created" }],
        });
        await client.bookings.cancel({ id: won.value.id });
      }
      const moved = await client.bookings.reschedule(input, { expectedVersion });
      expect(moved).toMatchObject({
        id: original.id,
        version: original.version + 1,
        createdAt: original.createdAt,
        bookingTypeId: "other",
        startsAt: destination,
        endsAt: "2099-01-02T09:45:00.000Z",
        allocations: [{ resourceId: "other" }],
      });
      expect((await client.bookings.history({ id: original.id })).events).toMatchObject([
        { type: "created" },
        {
          type: "rescheduled",
          payload: { from: { bookingTypeId: "visit" }, to: { bookingTypeId: "other" } },
        },
      ]);
      await expect(client.bookings.reschedule(input, { expectedVersion })).resolves.toEqual(moved);
      await expect(
        client.bookings.reschedule(
          { ...input, destinationBookingTypeId: "visit" },
          {
            expectedVersion,
          },
        ),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
      await expect(client.bookings.create(candidate)).resolves.toMatchObject({
        status: "confirmed",
      });
    });
  });

  it.each(["move", "transfer"] as const)(
    "returns and notifies the fresh create version after a concurrent %s and cancellation",
    async (operation) => {
      await fixture(async (pool) => {
        const tenantId = "fresh-create";
        const { client: later } = makeClient(pool, tenantId);
        await configure(later);
        if (operation === "transfer") await configureTransferDestination(later);
        const connection = await pool.connect();
        try {
          const adapter = postgresAdapter(session(connection), { schema });
          const execute = adapter.execute.bind(adapter);
          vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
            const result = await execute(command, options);
            if (command.type === "booking.create" && result.ok && !result.replayed) {
              // The query-only connection committed. Complete both later writes
              // through the separate pool before the first service can hydrate.
              const id = command.booking.id;
              await later.bookings.reschedule({
                id,
                startsAt: destination,
                ...(operation === "transfer" ? { destinationBookingTypeId: "other" } : {}),
              });
              await later.bookings.cancel({ id });
            }
            return result;
          });
          const observed: Booking[] = [];
          const first = createBooking({
            adapter,
            clock: { now: () => new Date(now) },
            hooks: {
              after: {
                "booking.created": (booking) => {
                  observed.push(booking);
                },
              },
            },
          }).forTenant(tenantId);
          const fresh = await first.bookings.create({ ...candidate, idempotencyKey: "request" });
          expect(fresh).toMatchObject({
            bookingTypeId: "visit",
            status: "confirmed",
            version: 1,
            startsAt,
            updatedAt: now,
            cancellation: null,
            allocations: [{ resourceId: "host", startsAt }],
          });
          expect(observed).toEqual([fresh]);
          const replay = await first.bookings.create({ ...candidate, idempotencyKey: "request" });
          expect(replay).toMatchObject({ status: "cancelled", version: 3, startsAt: destination });
          expect(observed).toHaveLength(1);
          expect(
            (await later.bookings.history({ id: fresh.id })).events.map(({ type, sequence }) => [
              type,
              sequence,
            ]),
          ).toEqual([
            ["created", 1],
            ["rescheduled", 2],
            ["cancelled", 3],
          ]);
        } finally {
          connection.release();
        }
      });
    },
  );

  it("commits one approval decision, which appears once in the webhook outbox", async () => {
    await fixture(async (pool) => {
      const tenantId = "manual-approval";
      const { client } = makeClient(pool, tenantId);
      await configure(client);
      await client.bookingTypes.update({ id: candidate.bookingTypeId, requiresConfirmation: true });
      expect(
        (await client.bookingTypes.get({ id: candidate.bookingTypeId })).requiresConfirmation,
      ).toBe(true);
      const pending = await client.bookings.create({ ...candidate, idempotencyKey: "request" });
      expect(pending).toMatchObject({ status: "pending", approvalRequired: true, version: 1 });
      await expect(client.bookings.create(candidate)).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });
      await expect(client.bookings.hold({ ...candidate, ttlMinutes: 10 })).rejects.toMatchObject({
        details: { reason: "approval_hold_unsupported" },
      });

      const decisions = await runRace(pool, tenantId, 2, (contender, transaction, index) =>
        index === 0
          ? contender.bookings.approve(
              { id: pending.id, idempotencyKey: "approve" },
              { transaction, expectedVersion: 1 },
            )
          : contender.bookings.reject(
              { id: pending.id, idempotencyKey: "reject", reason: "Unavailable" },
              { transaction, expectedVersion: 1 },
            ),
      );
      assertOneWinner(decisions, "VERSION_CONFLICT");
      const committed = await client.bookings.get({ id: pending.id });
      expect(committed).toMatchObject({
        approvalRequired: true,
        version: 2,
        allocations: pending.allocations,
      });
      expect(["confirmed", "rejected"]).toContain(committed.status);
      const type = committed.status === "confirmed" ? "approved" : "rejected";
      const { rows } = await pool.query(
        `SELECT type, sequence FROM "Services_Invariants".booking_events
         WHERE tenant_id = $1 AND booking_id = $2 ORDER BY outbox_position`,
        [tenantId, pending.id],
      );
      expect(rows).toEqual([
        { type: "created", sequence: 1 },
        { type, sequence: 2 },
      ]);
      await client.bookingTypes.update({
        id: candidate.bookingTypeId,
        requiresConfirmation: false,
      });
      expect(
        (await client.bookingTypes.get({ id: candidate.bookingTypeId })).requiresConfirmation,
      ).toBeUndefined();
      await expect(
        client.bookings.create({ ...candidate, startsAt: "2099-01-02T10:30:00Z" }),
      ).resolves.toMatchObject({
        status: "confirmed",
      });
    });
  });

  it("runs after hooks on a fresh connection after the owning PostgreSQL transaction commits", async () => {
    await fixture(async (pool) => {
      const tenantId = "hook-transactions";
      const adapter = postgresAdapter(fromPg(pool), { schema });
      const visible: string[] = [];
      const client = createBooking({
        adapter,
        clock: { now: () => new Date(now) },
        hooks: {
          after: {
            "booking.created": async (booking, context) => {
              const result = await context.bookings.get({ id: booking.id });
              visible.push(result.id);
            },
          },
        },
      }).forTenant(tenantId);
      await configure(client);

      await expect(
        client.transaction(async (scoped) => {
          await scoped.bookings.create(candidate);
          expect(visible).toEqual([]);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(visible).toEqual([]);

      const booking = await client.transaction(async (scoped) => {
        const result = await scoped.bookings.create({ ...candidate, idempotencyKey: "committed" });
        expect(visible).toEqual([]);
        return result;
      });
      expect(visible).toEqual([booking.id]);
      await client.bookings.create({ ...candidate, idempotencyKey: "committed" });
      expect(visible).toEqual([booking.id]);
    });
  });

  it("books a slot whose hold is overdue by the database clock before any sweep", async () => {
    await fixture(async (pool) => {
      const tenantId = "overdue-hold";
      const { client } = makeClient(pool, tenantId);
      await configure(client);
      const hold = await client.bookings.hold({ ...candidate, ttlMinutes: 1 });
      expect((await client.availability.check(candidate)).available).toBe(false);
      await expect(client.bookings.create(candidate)).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });

      await pool.query(
        `UPDATE "Services_Invariants".bookings SET hold_expires_at = date_trunc('milliseconds', clock_timestamp()) - interval '1 millisecond' WHERE tenant_id = $1 AND id = $2`,
        [tenantId, hold.id],
      );

      expect((await client.availability.check(candidate)).available).toBe(true);
      const booking = await client.bookings.create(candidate);
      expect(booking.status).toBe("confirmed");
      expect((await client.bookings.get({ id: hold.id }))?.status).toBe("held");
      await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 1 });
      expect(
        (await client.bookings.list({ status: "confirmed" })).items.map(({ id }) => id),
      ).toEqual([booking.id]);
    });
  });

  it("commits only one concurrent expiry and releases the slot for a replacement", async () => {
    await fixture(async (pool) => {
      const tenantId = "temporary-hold";
      const { client, adapter } = makeClient(pool, tenantId);
      await configure(client);
      const hold = await client.bookings.hold({ ...candidate, ttlMinutes: 1 });
      expect(hold).toMatchObject({ status: "held", version: 1, holdExpiresAt: expect.any(String) });
      await pool.query(
        `UPDATE "Services_Invariants".bookings SET hold_expires_at = date_trunc('milliseconds', clock_timestamp()) - interval '1 millisecond' WHERE tenant_id = $1 AND id = $2`,
        [tenantId, hold.id],
      );

      const outcomes = await runRace<Booking | { expired: number }>(
        pool,
        tenantId,
        5,
        (contender, transaction, index) =>
          index === 0
            ? contender.bookings.confirm({ id: hold.id, idempotencyKey: "late" }, { transaction })
            : contender.maintenance.expireHolds({ limit: 1 }, { transaction }),
      );
      expect(outcomes[0]?.status).toBe("rejected");
      if (outcomes[0]?.status === "rejected") {
        expect(["INVALID_TRANSITION", "VERSION_CONFLICT"]).toContain(outcomes[0].reason.code);
      }
      let expired = 0;
      for (const result of outcomes.slice(1)) {
        if (result.status === "rejected") throw result.reason;
        if ("expired" in result.value) expired += result.value.expired;
      }
      expect(expired).toBe(1);
      await expect(
        adapter.read.idempotency.find({ tenantId, scope: "bookings.confirm", key: "late" }),
      ).resolves.toBeNull();
      expect(
        (await client.bookings.history({ id: hold.id })).events.map(({ type }) => type),
      ).toEqual(["created", "expired"]);
      await expect(client.bookings.create(candidate)).resolves.toMatchObject({
        status: "confirmed",
      });
    });
  });

  it("S1/I7: list, check and create agree with independent initial state per candidate", async () => {
    await fixture(async (pool) => {
      const candidates = [
        "2099-01-02T09:00:00.000Z", // occupied
        "2099-01-02T09:30:00.000Z", // historical buffer only
        "2099-01-02T10:00:00.000Z", // exact touching blocked boundary
        "2099-01-02T10:05:00.000Z", // off-grid
        "2099-01-02T11:45:00.000Z", // cannot fit before closing
      ];
      for (const [index, start] of candidates.entries()) {
        const { client } = makeClient(pool, `s1-${index}`);
        await configure(client);
        await client.bookings.create(candidate);
        await client.bookingTypes.update({ id: "visit", bufferAfterMinutes: 0 });
        const input = { ...candidate, startsAt: start };
        const { slots } = await client.availability.list({
          bookingTypeId: "visit",
          range: { from: start, to: new Date(Date.parse(start) + 1).toISOString() },
        });
        const checked = await client.availability.check(input);
        expect(checked.available).toBe(slots.some((slot) => slot.startsAt === start));
        if (checked.available) {
          expect((await client.bookings.create(input)).startsAt).toBe(start);
        } else {
          await expect(client.bookings.create(input)).rejects.toMatchObject({
            code: checked.reason,
          });
        }
      }
    });
  });

  it("N5: twenty creates have one winner and 19 SLOT_UNAVAILABLE, including buffer-only conflicts", async () => {
    await fixture(async (pool) => {
      const rounds = process.env.CI ? 200 : 5;
      for (let round = 0; round < rounds; round++) {
        const tenantId = `race-${round}`;
        const { client, adapter } = makeClient(pool, tenantId);
        await configure(client);
        const results = await runRace(pool, tenantId, 20, (contender, transaction, index) =>
          contender.bookings.create(
            {
              ...candidate,
              // Booked ranges can merely touch, while snapshotted buffers overlap.
              startsAt: index % 2 === 0 ? startsAt : "2099-01-02T09:30:00.000Z",
              idempotencyKey: `attempt-${index}`,
            },
            { transaction },
          ),
        );
        assertOneWinner(results, "SLOT_UNAVAILABLE");
        const winner = results.find((result) => result.status === "fulfilled");
        expect(winner?.status).toBe("fulfilled");
        if (winner?.status !== "fulfilled") throw new Error("Missing winner");
        await assertSingleBooking(client, winner.value);
        for (const [index, result] of results.entries()) {
          const claim = await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.create",
            key: `attempt-${index}`,
          });
          if (result.status === "rejected") expect(claim).toBeNull();
          else expect(claim?.bookingId).toBe(winner.value.id);
        }
      }
    });
  }, 600_000);

  it("replays a concurrent winner when a new resource lacks per-call hours", async () => {
    await fixture(async (pool) => {
      const tenantId = "roster-replay";
      const { client } = makeClient(pool, tenantId);
      await configure(client);
      await configureTransferDestination(client);
      const hours = {
        timeZone: "UTC",
        rules: [],
        overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
      };
      const options = { policy: { schedules: { host: hours } } };
      const request = { ...candidate, idempotencyKey: "same-visit" };
      // Hold one connection for the twin. Its before hook runs after the first claim lookup.
      const connection = await pool.connect();
      try {
        const twin = createBooking({
          adapter: postgresAdapter(session(connection), { schema }),
          clock: { now: () => new Date(now) },
          hooks: {
            before: {
              "booking.create": async () => {
                await client.staff().bookings.create(request, options);
                await client.bookingTypes.update({
                  id: "visit",
                  assignments: [{ resourceId: "host" }, { resourceId: "other" }],
                });
              },
            },
          },
        }).forTenant(tenantId);
        const replay = await twin.staff().bookings.create(request, options);
        await assertSingleBooking(client, replay);
        expect(await client.staff().bookings.create(request, options)).toEqual(replay);
      } finally {
        connection.release();
      }
    });
  });

  it.each([false, true])(
    "admits one manual placement on a buffered conflict (allowEnded=%s)",
    async (allowEnded) => {
      await fixture(async (pool) => {
        const rounds = process.env.CI ? 200 : 5;
        for (let round = 0; round < rounds; round++) {
          const tenantId = `manual-race-${allowEnded}-${round}`;
          const day = allowEnded ? "2001-01-02" : "2099-01-02";
          const { client, adapter } = makeClient(pool, tenantId);
          await configure(client);
          // An hour apart, outside opening hours and off grid. A 30-minute visit and its
          // 30-minute buffer would fit, but the requested 45-minute visit blocks 75 minutes.
          const results = await runRace(pool, tenantId, 2, (contender, transaction, index) =>
            contender.staff().bookings.create(
              {
                bookingTypeId: "visit",
                startsAt: day + (index === 0 ? "T13:05:00Z" : "T14:05:00Z"),
                idempotencyKey: `walk-in-${index}`,
              },
              { transaction, placement: "manual", allowEnded, policy: { durationMinutes: 45 } },
            ),
          );
          assertOneWinner(results, "SLOT_UNAVAILABLE");
          const winner = results.find((result) => result.status === "fulfilled");
          if (winner?.status !== "fulfilled") throw new Error("Missing winner");
          await assertSingleBooking(client, winner.value);
          const loser = results.findIndex((result) => result.status === "rejected");
          const claim = await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.create",
            key: `walk-in-${loser}`,
          });
          expect(claim).toBeNull();
        }
      });
    },
    600_000,
  );

  it("ADR-0022: partially overlapping resource sets have one atomic winner", async () => {
    await fixture(async (pool) => {
      const rounds = process.env.CI ? 200 : 5;
      for (let round = 0; round < rounds; round++) {
        const tenantId = `fixed-set-${round}`;
        const { client, adapter } = makeClient(pool, tenantId);
        const hours = await client.schedules.create({
          name: "Shared hours",
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
        });
        const hosts = ["a-host", "b-host"];
        const room = "z-room";
        for (const resourceId of [...hosts, room]) {
          await client.resources.create({
            id: resourceId,
            kind: resourceId === room ? "room" : "person",
            name: resourceId,
          });
        }
        for (const [index, host] of hosts.entries()) {
          const [first, second] = index === 0 ? ([room, host] as const) : ([host, room] as const);
          await client.bookingTypes.create({
            id: `visit-${index}`,
            name: `Visit ${index}`,
            durationMinutes: 30,
            assignments: [
              { resourceId: first, scheduleId: hours.id },
              { resourceId: second, scheduleId: hours.id },
            ],
          });
        }

        const results = await runRace(pool, tenantId, 2, (contender, transaction, index) =>
          contender.bookings.create(
            { bookingTypeId: `visit-${index}`, startsAt, idempotencyKey: `attempt-${index}` },
            { transaction },
          ),
        );
        assertOneWinner(results, "SLOT_UNAVAILABLE");
        for (const [index, result] of results.entries()) {
          const claim = await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.create",
            key: `attempt-${index}`,
          });
          if (result.status === "fulfilled") {
            await assertSingleBooking(client, result.value);
            expect(result.value.allocations.map(({ resourceId }) => resourceId)).toEqual([
              hosts[index],
              room,
            ]);
            expect(claim?.bookingId).toBe(result.value.id);
          } else {
            expect(claim).toBeNull();
            const { blocked } = await adapter.read.bookings.findBlocking({
              tenantId,
              resourceIds: [hosts[index]!],
              range: { startMs: Date.parse(startsAt), endMs: Date.parse(startsAt) + 1 },
            });
            expect(blocked).toEqual([]);
          }
        }
      }
    });
  }, 600_000);

  it("ADR-0026 concurrent matching keys commit exactly one complete series", async () => {
    await fixture(async (pool) => {
      const rounds = process.env.CI ? 200 : 3;
      for (let round = 0; round < rounds; round++) {
        const tenantId = `series-replay-${round}`;
        const { client, adapter } = makeClient(pool, tenantId);
        const resource = await client.resources.create({ name: "Host", kind: "person" });
        await client.schedules.create({
          resourceId: resource.id,
          isDefault: true,
          name: "Open",
          timeZone: "UTC",
          rules: ([5, 6, 7] as const).map((weekday) => ({ weekday, start: "09:00", end: "11:00" })),
        });
        const type = await client.bookingTypes.create({
          name: "Follow-up",
          durationMinutes: 30,
          assignments: [{ resourceId: resource.id }],
        });
        const request = {
          bookingTypeId: type.id,
          startsAt,
          recurrence: { frequency: "daily", count: 3, timeZone: "UTC" } as const,
          idempotencyKey: "series",
        };

        const count = 4;
        const ready = barrier(count);
        const execute = adapter.execute.bind(adapter);
        const spy = vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
          if ("booking" in command && command.booking.seriesIndex === 0) await ready();
          return execute(command, options);
        });
        try {
          const results = await Promise.all(
            Array.from({ length: count }, () => client.bookings.createRecurring(request)),
          );
          const first = results[0]!;
          expect(first.bookings).toHaveLength(3);
          for (const result of results) expect(result).toEqual(first);
          expect((await client.bookings.list({})).items).toHaveLength(3);
          expect(
            await adapter.read.idempotency.find({
              tenantId,
              scope: "bookings.createRecurring",
              key: "series",
            }),
          ).toMatchObject({ bookingId: first.seriesId });
        } finally {
          spy.mockRestore();
        }
      }
    });
  }, 600_000);

  it("ADR-0025 prevents concurrent bookings on different hosts from exceeding the day limit", async () => {
    await fixture(async (pool) => {
      const rounds = process.env.CI ? 200 : 5;
      for (let round = 0; round < rounds; round++) {
        const tenantId = `daily-quota-${round}`;
        const { client, adapter } = makeClient(pool, tenantId);
        const hours = await client.schedules.create({
          name: "Open",
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "16:00" }] }],
        });
        const hosts = ["host-a", "host-b"] as const;
        for (const id of hosts) await client.resources.create({ id, kind: "person", name: id });
        const type = await client.bookingTypes.create({
          name: "Quota across hosts",
          durationMinutes: 30,
          assignmentStrategy: "round-robin",
          bookingLimits: { perDay: 1 },
          assignments: [
            { resourceId: hosts[0], scheduleId: hours.id },
            { resourceId: hosts[1], scheduleId: hours.id },
          ],
        });

        const outcomes = await runRace(pool, tenantId, 8, (contender, transaction, index) =>
          contender.bookings.create(
            {
              bookingTypeId: type.id,
              startsAt: new Date(Date.parse(startsAt) + index * 30 * 60_000).toISOString(),
              resourceId: hosts[index % hosts.length]!,
              idempotencyKey: `quota-${index}`,
            },
            { transaction },
          ),
        );
        assertOneWinner(outcomes, "SLOT_UNAVAILABLE");
        for (const [index, outcome] of outcomes.entries()) {
          const claim = await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.create",
            key: `quota-${index}`,
          });
          if (outcome.status === "fulfilled") {
            expect(claim?.bookingId).toBe(outcome.value.id);
          } else {
            expect(outcome.reason).toMatchObject({ details: { reason: "booking_limit_reached" } });
            expect(claim).toBeNull();
          }
        }
        expect((await client.bookings.list({})).items).toHaveLength(1);
      }
    });
  }, 600_000);

  it("ADR-0024 admits exactly one concurrent request for the last seat", async () => {
    await fixture(async (pool) => {
      const rounds = process.env.CI ? 200 : 5;
      for (let round = 0; round < rounds; round++) {
        const tenantId = `last-seat-${round}`;
        const { client, adapter } = makeClient(pool, tenantId);
        const room = await client.resources.create({ name: "Room", kind: "room", capacity: 3 });
        await client.schedules.create({
          name: "Shared hours",
          resourceId: room.id,
          isDefault: true,
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
        });
        const type = await client.bookingTypes.create({
          name: "Visit",
          durationMinutes: 30,
          assignments: [{ resourceId: room.id }],
        });
        const input = { bookingTypeId: type.id, startsAt };
        await client.bookings.create({ ...input, seats: 2 });

        const results = await runRace(pool, tenantId, 8, (contender, transaction, index) =>
          contender.bookings.create({ ...input, idempotencyKey: `seat-${index}` }, { transaction }),
        );
        assertOneWinner(results, "SLOT_UNAVAILABLE");
        for (const [index, result] of results.entries()) {
          const claim = await adapter.read.idempotency.find({
            tenantId,
            scope: "bookings.create",
            key: `seat-${index}`,
          });
          if (result.status === "fulfilled") expect(claim?.bookingId).toBe(result.value.id);
          else expect(claim).toBeNull();
        }
        expect((await client.bookings.list({})).items).toHaveLength(2);
        expect(await client.availability.check(input)).toEqual({
          available: false,
          reason: "SLOT_UNAVAILABLE",
        });
      }
    });
  }, 600_000);

  it("preserves live rotation across concurrent historical entries and independent tenants", async () => {
    await fixture(async (pool) => {
      const tenantId = "historical-pool";
      const { client } = makeClient(pool, tenantId);
      const hosts = ["a", "b"] as const;
      const setupPool = async (owner: Client) => {
        const schedule = await owner.schedules.create({
          name: "Hours",
          timeZone: "UTC",
          rules: [],
        });
        for (const id of hosts) await owner.resources.create({ id, kind: "person", name: id });
        await owner.bookingTypes.create({
          id: "pool",
          name: "Pool",
          durationMinutes: 30,
          assignmentStrategy: "round-robin",
          assignments: [
            { resourceId: hosts[0], scheduleId: schedule.id },
            { resourceId: hosts[1], scheduleId: schedule.id },
          ],
        });
      };
      const other = client.forTenant("other-tenant");
      await setupPool(client);
      await setupPool(other);
      const manual = { placement: "manual" } as const;
      const historical = { ...manual, allowEnded: true };
      const live = { bookingTypeId: "pool", startsAt };
      const past = { bookingTypeId: "pool", startsAt: "2098-01-01T00:00:00Z", resourceId: "a" };
      await other.staff().bookings.create(live, manual);
      const receipt = { ...past, idempotencyKey: "initial" };
      const recorded = await client.staff().bookings.create(receipt, historical);
      expect(await client.staff().bookings.create(receipt, historical)).toEqual(recorded);

      const rounds = process.env.CI ? 200 : 5;
      for (let i = 0; i < rounds; i++) {
        const results = await runRace(pool, tenantId, 2, (contender, transaction, index) => {
          const request = index === 0 ? live : past;
          const start = Date.parse(request.startsAt) + (i + 1) * 3_600_000;
          return contender.staff().bookings.create(
            {
              ...request,
              startsAt: new Date(start).toISOString(),
              idempotencyKey: `race-${i}-${index}`,
            },
            { ...historical, transaction },
          );
        });
        expect(results).toMatchObject([
          { status: "fulfilled", value: { allocations: [{ resourceId: hosts[i % 2] }] } },
          { status: "fulfilled", value: { allocations: [{ resourceId: "a" }] } },
        ]);
      }
      const next = await other
        .staff()
        .bookings.create({ ...live, startsAt: "2099-01-03T09:00:00Z" }, manual);
      expect(next.allocations[0]?.resourceId).toBe("b");
    });
  }, 600_000);

  it("rejects replacement hours on a replayed series move", async () => {
    await fixture(async (pool) => {
      const { client } = makeClient(pool, "series-replay");
      await configure(client);
      const schedule = await client.schedules.create({
        name: "Daily",
        timeZone: "UTC",
        rules: [
          { weekday: 5, start: "09:00", end: "12:00" },
          { weekday: 6, start: "09:00", end: "12:00" },
        ],
      });
      await client.bookingTypes.update({
        id: "visit",
        assignments: [{ resourceId: "host", scheduleId: schedule.id }],
      });
      const { bookings } = await client.bookings.createRecurring({
        ...candidate,
        recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
      });
      const id = bookings[0]!.id;
      const move = { id, startsAt: destination, idempotencyKey: "move" };
      const moved = await client.bookings.reschedule(move);
      await expect(
        client.staff().bookings.reschedule(move, { policy: { schedule } }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { path: ["options", "policy"] },
      });
      expect(await client.bookings.reschedule(move)).toEqual(moved);
      expect((await client.bookings.history({ id })).events).toHaveLength(2);
    });
  });

  it("round-robin serializes selection and hands out one distinct host per concurrent booking", async () => {
    await fixture(async (pool) => {
      const tenantId = "round-robin";
      const { client, adapter } = makeClient(pool, tenantId);
      const hours = await client.schedules.create({
        name: "Shared hours",
        timeZone: "UTC",
        rules: [],
        overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
      });
      const hosts = ["a-host", "b-host"] as const;
      for (const id of hosts) await client.resources.create({ id, kind: "person", name: id });
      await client.bookingTypes.create({
        id: "pool",
        name: "Host pool",
        durationMinutes: 30,
        assignmentStrategy: "round-robin",
        assignments: [
          { resourceId: hosts[0], scheduleId: hours.id },
          { resourceId: hosts[1], scheduleId: hours.id },
        ],
      });
      const results = await runRace(pool, tenantId, 3, (contender, transaction, index) =>
        contender.bookings.create(
          { bookingTypeId: "pool", startsAt, idempotencyKey: `attempt-${index}` },
          { transaction },
        ),
      );

      const awards = [];
      for (const [index, result] of results.entries()) {
        const claim = await adapter.read.idempotency.find({
          tenantId,
          scope: "bookings.create",
          key: `attempt-${index}`,
        });
        if (result.status === "fulfilled") {
          expect(result.value.allocations).toHaveLength(1);
          awards.push(result.value.allocations[0]?.resourceId);
          expect(claim?.bookingId).toBe(result.value.id);
        } else {
          expect(result.reason).toMatchObject({ code: "SLOT_UNAVAILABLE" });
          expect(claim).toBeNull();
        }
      }
      expect(awards).toHaveLength(hosts.length);
      expect(new Set(awards)).toEqual(new Set(hosts));
      expect((await client.bookings.list({})).items).toHaveLength(2);
    });
  });

  it("replay races create one booking; replay returns current state after reschedule, cancellation and archive", async () => {
    await fixture(async (pool) => {
      const { client, adapter } = makeClient(pool, "replay");
      await configure(client);
      const request = { ...candidate, idempotencyKey: "same-key" };
      const results = await runRace(pool, "replay", 20, (contender, transaction) =>
        contender.bookings.create(request, { transaction }),
      );
      expect(results.every((result) => result.status === "fulfilled")).toBe(true);
      const booking = await client.bookings.create(request);
      for (const result of results) {
        if (result.status === "fulfilled") expect(result.value.id).toBe(booking.id);
      }
      await assertSingleBooking(client, booking);
      const moved = await client.bookings.reschedule({ id: booking.id, startsAt: destination });
      expect(await client.bookings.create(request)).toEqual(moved);
      const cancelled = await client.bookings.cancel({ id: booking.id });
      await client.bookingTypes.archive({ id: "visit" });
      const lateClient = createBooking({
        adapter,
        clock: { now: () => new Date("2099-01-03T00:00:00.000Z") },
      }).forTenant("replay");
      expect(await lateClient.bookings.create(request)).toEqual(cancelled);
      expect((await client.bookings.history({ id: booking.id })).events).toHaveLength(3);
      await expect(
        client.bookings.create({ ...request, startsAt: destination }),
      ).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
      });
    });
  });

  it("a second connection taking the previewed destination leaves the original appointment intact", async () => {
    await fixture(async (pool) => {
      const tenantId = "preview-contention";
      const { client, adapter } = makeClient(pool, tenantId);
      const { client: other } = makeClient(pool, tenantId);
      await configure(client);
      const original = await client.bookings.create(candidate);
      const range = { from: "2099-01-02T10:00:00.000Z", to: "2099-01-02T10:15:00.000Z" };
      const execute = adapter.execute.bind(adapter);
      const rounds = process.env.CI ? 200 : 5;

      for (let round = 0; round < rounds; round++) {
        const preview = await client.availability.listForReschedule({
          bookingId: original.id,
          range,
        });
        expect(preview.slots.map((slot) => slot.startsAt)).toEqual([range.from]);
        let winner: Booking | undefined;
        // The mover already holds one pool connection. Commit the competing reservation
        // on another connection after destination checks and before the atomic move.
        const interleave = vi
          .spyOn(adapter, "execute")
          .mockImplementation(async (command, options) => {
            if (command.type === "booking.reschedule") {
              winner = await other.bookings.create({ ...candidate, startsAt: range.from });
            }
            return execute(command, options);
          });
        try {
          await client.transaction(async (scoped) => {
            await expect(
              scoped.bookings.reschedule(
                { id: original.id, startsAt: preview.slots[0]!.startsAt },
                { expectedVersion: preview.bookingVersion },
              ),
            ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
          });
        } finally {
          interleave.mockRestore();
        }
        expect(winner?.startsAt).toBe(range.from);
        expect(await client.bookings.get({ id: original.id })).toEqual(original);
        expect((await client.bookings.history({ id: original.id })).events).toHaveLength(1);
        await other.bookings.cancel({ id: winner!.id });
      }
    });
  }, 600_000);

  it("N6/N7: reschedules over its own range, rolls back another booking conflict, cancels then rebooks", async () => {
    await fixture(async (pool) => {
      const { client } = makeClient(pool, "lifecycle");
      await configure(client);
      const booking = await client.bookings.create({
        ...candidate,
        metadata: { purpose: "Visit" },
        attendees: [{ name: "Guest", email: "guest@example.com" }],
      });
      const moved = await client.bookings.reschedule({ id: booking.id, startsAt: destination });
      expect(moved).toMatchObject({
        id: booking.id,
        version: 2,
        startsAt: destination,
        attendees: booking.attendees,
        metadata: booking.metadata,
        createdAt: booking.createdAt,
      });
      await client.bookings.create({ ...candidate, startsAt: "2099-01-02T11:00:00Z" });
      const history = await client.bookings.history({ id: booking.id });
      await expect(
        client.bookings.reschedule({
          id: booking.id,
          startsAt: "2099-01-02T10:15:00Z",
        }),
      ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
      expect(await client.bookings.get({ id: booking.id })).toEqual(moved);
      expect(await client.bookings.history({ id: booking.id })).toEqual(history);
      await expect(
        client.bookings.cancel({ id: booking.id }, { expectedVersion: 1 }),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      await client.bookings.cancel({ id: booking.id });
      const replacement = await client.bookings.create({ ...candidate, startsAt: destination });
      expect(replacement.id).not.toBe(booking.id);
      expect((await client.bookings.history({ id: booking.id })).events).toHaveLength(3);
    });
  });

  it("isolates matching resource/type IDs, allocations, keys and history by tenant", async () => {
    await fixture(async (pool) => {
      const { client } = makeClient(pool, "tenant-a");
      const other = client.forTenant("tenant-b");
      await configure(client);
      await configure(other);
      const request = { ...candidate, idempotencyKey: "shared-key" };
      const booking = await client.bookings.create(request);
      expect((await other.availability.check(candidate)).available).toBe(true);
      const maliciousTenantInput = { ...request, tenantId: "tenant-a" };
      const otherBooking = await other.bookings.create(maliciousTenantInput);
      expect(otherBooking.id).not.toBe(booking.id);
      await assertSingleBooking(client, booking);
      await assertSingleBooking(other, otherBooking);
      await expect(other.bookings.get({ id: booking.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(other.bookings.history({ id: booking.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(other.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });
  });

  it.each(["type", "resource", "schedule"] as const)(
    "books through an unrelated %s edit that a second session commits after admission",
    async (change) => {
      await fixture(async (pool) => {
        const tenantId = "admission";
        const { client, adapter } = makeClient(pool, tenantId);
        const { client: editor } = makeClient(pool, tenantId);
        await configure(client);
        const schedule = (await client.schedules.list({})).items[0]!;
        const execute = adapter.execute.bind(adapter);
        vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
          if (change === "type") await editor.bookingTypes.update({ id: "visit", name: "Renamed" });
          if (change === "resource") await editor.resources.update({ id: "host", name: "Renamed" });
          if (change === "schedule")
            await editor.schedules.setOverrides({
              id: schedule.id,
              overrides: [{ date: "2099-06-01", intervals: [] }],
            });
          return execute(command, options);
        });

        const request = { ...candidate, idempotencyKey: "edited" };
        const booking = await client.transaction((tx) => tx.bookings.create(request));

        expect(booking).toMatchObject({ status: "confirmed", startsAt, version: 1 });
        expect((await client.bookings.list({})).items).toEqual([booking]);
        expect(await client.bookings.create(request)).toEqual(booking);
      });
    },
  );

  it.each([
    ["resource", "VALIDATION_FAILED"],
    ["schedule", "OUTSIDE_AVAILABILITY"],
  ] as const)(
    "refuses with the current rule when a second session's %s edit stops admitting the booking",
    async (change, code) => {
      await fixture(async (pool) => {
        const tenantId = "admission";
        const { client, adapter } = makeClient(pool, tenantId);
        const { client: editor } = makeClient(pool, tenantId);
        await configure(client);
        const schedule = (await client.schedules.list({})).items[0]!;
        const execute = adapter.execute.bind(adapter);
        vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
          if (change === "resource") await editor.resources.archive({ id: "host" });
          if (change === "schedule")
            await editor.schedules.setOverrides({
              id: schedule.id,
              overrides: [{ date: "2099-01-02", intervals: [] }],
            });
          return execute(command, options);
        });
        await expect(
          client.transaction((tx) => tx.bookings.create({ ...candidate, idempotencyKey: "stale" })),
        ).rejects.toMatchObject({ code });
        expect((await client.bookings.list({})).items).toHaveLength(0);
        expect(
          await adapter.read.idempotency.find({ tenantId, scope: "bookings.create", key: "stale" }),
        ).toBeNull();
      });
    },
  );

  it("returns each successful configuration writer's own version across competing commits", async () => {
    await fixture(async (pool) => {
      const { client, adapter } = makeClient(pool, "hydration");
      const { client: editor } = makeClient(pool, "hydration");
      await configure(client);
      const schedule = (await client.schedules.list({})).items[0]!;
      const patches = [
        (c: Client, name: string) => c.resources.update({ id: "host", name }),
        (c: Client, name: string) => c.schedules.update({ id: schedule.id, name }),
        (c: Client, name: string) => c.bookingTypes.update({ id: "visit", name }),
      ];
      for (const patch of patches) {
        const execute = adapter.execute.bind(adapter);
        let laterVersion = 0;
        const observer = vi
          .spyOn(adapter, "execute")
          .mockImplementationOnce(async (command, options) => {
            const outcome = await execute(command, options);
            laterVersion = (await patch(editor, "Later")).version;
            return outcome;
          });
        try {
          const first = await patch(client, "Earlier");
          expect(first).toMatchObject({ name: "Earlier", version: laterVersion - 1 });
        } finally {
          observer.mockRestore();
        }
      }
    });
  });

  it("concurrent configuration patches fail with VERSION_CONFLICT without losing the winner", async () => {
    await fixture(async (pool) => {
      const { client } = makeClient(pool, "versions");
      await configure(client);
      const schedule = (await client.schedules.list({})).items[0]!;
      const patches = [
        (contender: Client, transaction: SqlExecutor, index: number) =>
          contender.resources.update({ id: "host", name: `Host ${index}` }, { transaction }),
        (contender: Client, transaction: SqlExecutor, index: number) =>
          contender.schedules.update({ id: schedule.id, name: `Hours ${index}` }, { transaction }),
        (contender: Client, transaction: SqlExecutor, index: number) =>
          contender.bookingTypes.update({ id: "visit", name: `Visit ${index}` }, { transaction }),
      ];
      for (const patch of patches) {
        const results = await runRace<Resource | Schedule | BookingType>(
          pool,
          "versions",
          2,
          patch,
        );
        assertOneWinner(results, "VERSION_CONFLICT");
        const winner = results.find((result) => result.status === "fulfilled");
        if (winner?.status !== "fulfilled") throw new Error("Missing winner");
        const aggregate = winner.value;
        const reads = [
          () => client.resources.get({ id: aggregate.id }),
          () => client.schedules.get({ id: aggregate.id }),
          () => client.bookingTypes.get({ id: aggregate.id }),
        ];
        const index = patches.indexOf(patch);
        expect(await reads[index]!()).toEqual(aggregate);
      }
    });
  });

  it("joined command conflict preserves earlier writes and leaves the caller transaction usable", async () => {
    await fixture(async (pool) => {
      const { adapter, client } = makeClient(pool, "joined");
      await configure(client);
      const connection = await pool.connect();
      await connection.query("BEGIN");
      const transaction = session(connection);
      try {
        await client.resources.create(
          { id: "earlier", kind: "room", name: "Earlier" },
          { transaction },
        );
        const execute = adapter.execute.bind(adapter);
        // Commit a competing booking after the joined service's preflight. This forces
        // the exclusion conflict through the command savepoint, rather than the engine.
        const spy = vi
          .spyOn(adapter, "execute")
          .mockImplementationOnce(async (command, options) => {
            await makeClient(pool, "joined").client.bookings.create(candidate);
            return execute(command, options);
          });
        try {
          await expect(
            client.bookings.create({ ...candidate, idempotencyKey: "loser" }, { transaction }),
          ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
        } finally {
          spy.mockRestore();
        }
        await client.resources.update({ id: "earlier", name: "Still usable" }, { transaction });
        expect((await client.bookings.list({}, { transaction })).items).toHaveLength(1);
        expect(
          await adapter.read.idempotency.find(
            {
              tenantId: "joined",
              scope: "bookings.create",
              key: "loser",
            },
            { transaction },
          ),
        ).toBeNull();
        expect((await connection.query("COMMIT")).command).toBe("COMMIT");
        expect(await client.resources.get({ id: "earlier" })).toMatchObject({
          name: "Still usable",
        });
        const bookings = (await client.bookings.list({})).items;
        expect(bookings).toHaveLength(1);
        expect((await client.bookings.history({ id: bookings[0]!.id })).events).toHaveLength(1);
      } finally {
        await connection.query("ROLLBACK");
        connection.release();
      }
    });
  });

  it("owned composition rolls back configuration, bookings, events and claims on callback failure", async () => {
    await fixture(async (pool) => {
      const { adapter, client } = makeClient(pool, "owned");
      await configure(client);
      const failure = new Error("Abort composition");
      let bookingId = "";
      await expect(
        client.transaction(async (bound) => {
          await bound.resources.create({ id: "rolled-back", kind: "room", name: "Transient" });
          await bound.bookingTypes.update({ id: "visit", name: "Transient" });
          const booking = await bound.bookings.create({ ...candidate, idempotencyKey: "rollback" });
          bookingId = booking.id;
          expect((await bound.bookings.history({ id: booking.id })).events).toHaveLength(1);
          throw failure;
        }),
      ).rejects.toBe(failure);
      await expect(client.resources.get({ id: "rolled-back" })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(await client.bookingTypes.get({ id: "visit" })).toMatchObject({
        name: "Visit",
        version: 1,
      });
      expect((await client.bookings.list({})).items).toEqual([]);
      expect((await adapter.read.events.list({ tenantId: "owned", bookingId })).events).toEqual([]);
      expect(
        await adapter.read.idempotency.find({
          tenantId: "owned",
          scope: "bookings.create",
          key: "rollback",
        }),
      ).toBeNull();
      expect((await client.bookings.create(candidate)).status).toBe("confirmed");
    });
  });
});
