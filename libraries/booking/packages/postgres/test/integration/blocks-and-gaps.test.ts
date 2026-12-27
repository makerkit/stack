import { createBooking, type BookingClient } from "@makerkit/booking";
import { postgresAdapter } from "@makerkit/booking-postgres";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing";
import type { Client } from "pg";
import { expect, inject, it } from "vite-plus/test";
import { migrate } from "../helpers/session.ts";

type Tenant = BookingClient<SqlExecutor>;
type Write<T> = (client: Tenant) => Promise<T>;
const schema = "Resource_Admission";
const clock = fakeClock("2099-01-02T08:00:00Z");
const at = (time: string) => `2099-01-02T${time}:00.000Z`;
const resourceId = "studio";
const range = { from: at("09:00"), to: at("12:00") };
const closure = { resourceId, startsAt: at("09:15"), endsAt: null };
const early = { bookingTypeId: "visit", startsAt: at("09:00") };
const late = { bookingTypeId: "consultation", startsAt: at("09:39") };
const gap = { policy: { gapMinutes: 10 } };
const unavailable = { code: "SLOT_UNAVAILABLE" };
const rounds = process.env.CI ? 200 : 2;

function tenant(connection: Client, tenantId: string) {
  const adapter = postgresAdapter(fromPg(connection), { schema, clock });
  return createBooking({ adapter, clock }).forTenant(tenantId);
}

async function configure(client: Tenant, capacity: number) {
  await client.resources.create({ id: resourceId, name: "Studio", kind: "room", capacity });
  await client.schedules.create({
    name: "Hours",
    resourceId,
    isDefault: true,
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: "2099-01-02", intervals: [{ start: "08:30", end: "12:00" }] }],
  });
  // Separate types avoid accidentally serializing a gap check on a shared type lock.
  for (const id of [early.bookingTypeId, late.bookingTypeId]) {
    await client.bookingTypes.create({
      id,
      name: id,
      durationMinutes: 30,
      slotIntervalMinutes: 1,
      assignments: [{ resourceId }],
    });
  }
}

/** Hold an uncommitted winner until PostgreSQL identifies it as the second session's blocker. */
function competingWrite(writer: Client, waiterPid: number, first: Tenant, second: Tenant) {
  return async <T>(winner: Write<unknown>, contender: Write<T>) => {
    let pending: Promise<T> | undefined;
    try {
      await first.transaction(async (tx) => {
        await winner(tx);
        pending = contender(second);
        // The assertion below awaits the pending outcome after commit. Observe early rejection too.
        void pending.catch(() => {});
        await expect
          .poll(
            async () => {
              const { rows } = await writer.query<{ blocked: boolean }>(
                "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
                [waiterPid],
              );
              return rows[0]!.blocked;
            },
            { interval: 5, timeout: 5_000 },
          )
          .toBe(true);
      });
    } catch (error) {
      await pending?.catch(() => {});
      throw error;
    }
    return pending!;
  };
}

async function withWriters(
  run: (client: Tenant, race: ReturnType<typeof competingWrite>, round: number) => Promise<void>,
  capacity = 1,
) {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (writer) => {
    await migrate({ client: writer, schema });
    try {
      await withClient(url, async (waiter) => {
        const { rows } = await waiter.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        for (let round = 0; round < rounds; round++) {
          const id = `clinic-${round}`;
          const first = tenant(writer, id);
          const second = tenant(waiter, id);
          await configure(first, capacity);
          await run(first, competingWrite(writer, rows[0]!.pid, first, second), round);
        }
      });
    } finally {
      await writer.query(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`);
    }
  });
}

it.each(["block", "booking"] as const)(
  "serializes a whole-room closure with a single-seat booking when the %s commits first",
  async (winner) => {
    await withWriters(async (client, race) => {
      const block = (tx: Tenant) => tx.staff().blocks.create(closure);
      const book = (tx: Tenant) => tx.bookings.create(early);
      const blocked = winner === "block";
      await expect(blocked ? race(block, book) : race(book, block)).rejects.toMatchObject(
        unavailable,
      );
      expect((await client.blocks.list({ resourceId, range })).items).toHaveLength(blocked ? 1 : 0);
      expect((await client.bookings.list()).items).toHaveLength(blocked ? 0 : 1);
      const after = await client.availability.check(late);
      expect(after.available).toBe(!blocked);
    }, 4);
  },
  120_000,
);

it("rejects nine minutes of separation in both directions but admits exactly ten", async () => {
  await withWriters(async (client, race, round) => {
    const earlierFirst = round % 2 === 0;
    const winner = earlierFirst ? early : late;
    const loser = earlierFirst ? late : early;
    const book = (visit: typeof early) => (tx: Tenant) => tx.staff().bookings.create(visit, gap);
    await expect(race(book(winner), book(loser))).rejects.toMatchObject(unavailable);
    expect((await client.bookings.list()).items).toMatchObject([{ startsAt: winner.startsAt }]);
    // The gap is transient. The same time passes without the extra policy.
    expect((await client.availability.check(loser)).available).toBe(true);
    const startsAt = earlierFirst ? at("09:40") : at("08:59");
    await client.staff().bookings.create({ ...loser, startsAt }, gap);
  });
}, 120_000);

it("a blocked move preserves the original booking, version and allocations", async () => {
  await withWriters(async (client, race) => {
    const original = await client.bookings.create({ ...late, startsAt: at("11:00") });
    await expect(
      race(
        (tx) => tx.staff().bookings.create(early, gap),
        (tx) =>
          tx
            .staff()
            .bookings.reschedule(
              { id: original.id, startsAt: late.startsAt },
              { ...gap, expectedVersion: original.version },
            ),
      ),
    ).rejects.toMatchObject(unavailable);
    expect(await client.bookings.get({ id: original.id })).toEqual(original);
    expect((await client.bookings.list()).items).toHaveLength(2);
  });
}, 120_000);

it("a concurrent replay of a closure key returns the winner without a second block", async () => {
  await withWriters(async (client, race) => {
    const create = (tx: Tenant) =>
      tx.staff().blocks.create({ ...closure, idempotencyKey: "closure" });
    const result = await race(create, create);
    expect((await client.blocks.list({ resourceId, range })).items).toMatchObject([
      { id: result.id },
    ]);
  });
}, 120_000);

it.each(["closure", "gap", "booking"] as const)(
  "retries a stale snapshot and refuses the conflict after a concurrent %s",
  async (winner) => {
    const url = await getWorkerDatabaseUrl(inject);
    await withClient(url, async (writer) => {
      await migrate({ client: writer, schema });
      try {
        const first = tenant(writer, winner);
        await configure(first, 1);
        await withClient(url, async (reader) => {
          const adapter = postgresAdapter(fromPg(reader), { schema, clock });
          const stale = createBooking({ adapter, clock }).forTenant(winner);
          let attempts = 0;
          const competing = adapter.transaction!(async (transaction) => {
            attempts++;
            await transaction.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
            await transaction.query("SELECT 1", []);
            if (attempts === 1) {
              if (winner === "closure") await first.staff().blocks.create(closure);
              else await first.bookings.create(early);
            }
            if (winner === "booking") await stale.staff().blocks.create(closure, { transaction });
            else if (winner === "gap")
              await stale.staff().bookings.create(late, { transaction, ...gap });
            else await stale.bookings.create(early, { transaction });
          });
          await expect(competing).rejects.toMatchObject(unavailable);
          expect(attempts).toBe(2);
        });
        expect((await first.bookings.list()).items).toHaveLength(winner === "closure" ? 0 : 1);
        expect((await first.blocks.list({ resourceId, range })).items).toHaveLength(
          winner === "closure" ? 1 : 0,
        );
      } finally {
        await writer.query(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`);
      }
    });
  },
);

it("returns UTC boundary instants on create, replay and cancel in a non-UTC session", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (connection) => {
    await migrate({ client: connection, schema });
    try {
      await connection.query("SET TIME ZONE 'America/New_York'");
      const client = tenant(connection, "boundary");
      await configure(client, 1);
      const request = {
        ...closure,
        startsAt: "0001-01-01T00:00:00.001Z",
        idempotencyKey: "historical",
      };
      const blocks = client.staff().blocks;
      const block = await blocks.create(request);
      expect(block.startsAt).toBe(request.startsAt);
      expect(await blocks.create(request)).toEqual(block);
      expect((await client.blocks.list({ resourceId, range })).items[0]?.startsAt).toBe(
        request.startsAt,
      );
      const cancelled = await blocks.cancel({ id: block.id });
      expect(cancelled.startsAt).toBe(request.startsAt);
      expect(cancelled.cancelledAt).toBe(at("08:00"));
      const adapter = postgresAdapter(fromPg(connection), { schema, clock });
      expect(
        await adapter.read.idempotency.find({
          tenantId: "boundary",
          scope: "blocks.create",
          key: "historical",
        }),
      ).toMatchObject({ bookingId: null, blockId: block.id });
    } finally {
      await connection.query(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`);
    }
  });
});

it("releases holds at their deadline and rejects expired block claims without reserving time", async () => {
  const url = await getWorkerDatabaseUrl(inject);
  await withClient(url, async (connection) => {
    await migrate({ client: connection, schema });
    try {
      const timer = fakeClock(at("08:00"));
      const adapter = postgresAdapter(fromPg(connection), { schema, clock: timer });
      const client = createBooking({ adapter, clock: timer }).forTenant("deadlines");
      await configure(client, 1);
      const hold = await client.bookings.hold({ ...early, ttlMinutes: 1 });
      const staff = client.staff();
      const request = { ...closure, idempotencyKey: "release" };
      timer.set("2099-01-02T08:00:59.999Z");
      await expect(staff.blocks.create(request)).rejects.toMatchObject(unavailable);
      expect((await staff.availability.check(late, gap)).available).toBe(false);

      timer.set(at("08:01"));
      expect((await staff.availability.check(late, gap)).available).toBe(true);
      const block = await staff.blocks.create(request);
      await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
      });
      const result = await adapter.blocks!.write({
        type: "block.cancel",
        tenantId: "deadlines",
        id: block.id,
        idempotency: {
          scope: "blocks.cancel",
          key: "skewed",
          requestHash: "cancel",
          expiresAt: at("08:01"),
        },
      });
      expect(result).toEqual({ ok: false, reason: "idempotency_clock_skew" });
      expect((await staff.blocks.list({ resourceId, range })).items).toEqual([block]);
      await staff.blocks.cancel({ id: block.id });
      await staff.bookings.create(late, { policy: { gapMinutes: 2147483647 } });
    } finally {
      await connection.query(`DROP SCHEMA ${quoteIdent(schema)} CASCADE`);
    }
  });
});

it("serializes a block resize with a booking and preserves the old interval on failure", async () => {
  await withWriters(async (client, race, round) => {
    const blocks = client.staff().blocks;
    const original = await blocks.create({
      resourceId,
      startsAt: at("10:00"),
      endsAt: at("10:30"),
      reason: "lunch",
    });
    const change = { id: original.id, startsAt: at("09:15"), endsAt: null, idempotencyKey: "edit" };
    const move = (tx: Tenant) => tx.staff().blocks.reschedule(change);
    const book = (tx: Tenant) => tx.bookings.create(early);
    if (round % 2 === 0) {
      await expect(race(move, book)).rejects.toMatchObject(unavailable);
      expect(await blocks.reschedule(change)).toEqual({
        ...original,
        startsAt: change.startsAt,
        endsAt: null,
      });
    } else {
      await expect(race(book, move)).rejects.toMatchObject(unavailable);
      expect((await blocks.list({ resourceIds: [resourceId, "other"], range })).items).toEqual([
        original,
      ]);
      expect(await blocks.reschedule({ ...change, startsAt: at("09:30") })).toMatchObject({
        id: original.id,
        reason: "lunch",
      });
    }
    await expect(
      race(
        (tx) => tx.staff().blocks.cancel({ id: original.id }),
        (tx) =>
          tx.staff().blocks.reschedule({ id: original.id, startsAt: at("11:00"), endsAt: null }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await blocks.list({ resourceIds: [resourceId], range })).items).toEqual([]);
  });
}, 120000);
