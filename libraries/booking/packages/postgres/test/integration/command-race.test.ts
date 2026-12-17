import { getWorkerDatabaseUrl, withClient } from "@makerkit/booking-testing/integration";
import type { BookingCommand, CommandResult } from "@makerkit/booking/adapter";
import pg from "pg";
import type { Client, Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { quoteSchemaName } from "../../src/internal/schema-name.ts";
import { executeRaceCommand, runCommandRace } from "../helpers/command-race.ts";
import { installCommandCandidate } from "../helpers/install-command-candidate.ts";

const schema = "Command_Race";
const s = quoteSchemaName(schema);
const contenders = 20;
const rounds = process.env.CI ? 200 : 1;
const createdAt = "2026-02-01T12:00:00.123Z";
const eventAt = "2026-02-02T12:00:00.456Z";
const startsAt = "2026-02-10T09:00:00.000Z";
const endsAt = "2026-02-10T09:30:00.000Z";
type Create = Extract<BookingCommand, { type: "booking.create" }>;
type Reschedule = Extract<BookingCommand, { type: "booking.reschedule" }>;
type SetStatus = Extract<BookingCommand, { type: "booking.setStatus" }>;
type AllocationRow = {
  id: string;
  resource_id: string;
  booking_id: string;
  blocking: boolean;
  starts_at: string;
  ends_at: string;
};

function claim(key: string) {
  return {
    scope: "command-race",
    key,
    requestHash: `hash:${key}`,
    expiresAt: "9999-01-01T00:00:00.000Z",
  };
}

function allocations(resourceIds: string[], start = startsAt, end = endsAt) {
  return resourceIds.map((resourceId) => ({
    resourceId,
    startsAt: start,
    endsAt: end,
    blockedStartsAt: start,
    blockedEndsAt: end,
  }));
}

function create(id: string, resourceIds = ["r", "z"]): Create {
  return {
    type: "booking.create",
    tenantId: "a",
    idempotency: claim(id),
    booking: {
      id,
      tenantId: "a",
      bookingTypeId: "bt",
      status: "confirmed",
      startsAt,
      endsAt,
      version: 1,
      cancellation: null,
      metadata: {},
      createdAt,
      updatedAt: createdAt,
      allocations: allocations(resourceIds),
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: null,
          externalId: null,
          role: "attendee",
          metadata: {},
        },
      ],
    },
    event: {
      id: `${id}:created`,
      tenantId: "a",
      bookingId: id,
      type: "created",
      at: createdAt,
      payload: { v: 1 },
    },
  };
}

function reschedule(id: string, reverse: boolean): Reschedule {
  const start = reverse ? "2026-02-10T09:20:00.000Z" : "2026-02-10T09:15:00.000Z";
  const end = reverse ? "2026-02-10T09:50:00.000Z" : "2026-02-10T09:45:00.000Z";

  return {
    type: "booking.reschedule",
    tenantId: "a",
    bookingId: "original",
    expectedVersion: 1,
    idempotency: claim(id),
    startsAt: start,
    endsAt: end,
    allocations: allocations(reverse ? ["z", "r"] : ["r", "z"], start, end),
    event: {
      ...create("original").event,
      id,
      type: "rescheduled",
      at: eventAt,
      payload: { v: 1, from: startsAt, to: start },
    },
  };
}

function setStatus(id: string, status: "cancelled" | "confirmed", version: number): SetStatus {
  return {
    type: "booking.setStatus",
    tenantId: "a",
    bookingId: "original",
    expectedVersion: version,
    idempotency: claim(id),
    status,
    blocking: status === "confirmed",
    cancellation: status === "cancelled" ? { at: eventAt, reason: "Cancelled" } : null,
    event: {
      ...create("original").event,
      id,
      type: status === "cancelled" ? "cancelled" : "created",
      at: eventAt,
    },
  };
}

async function withCandidate(run: (client: Client, pool: Pool) => Promise<void>): Promise<void> {
  const url = await getWorkerDatabaseUrl(inject);
  const pool = new pg.Pool({
    connectionString: url,
    max: contenders,
    connectionTimeoutMillis: 10_000,
  });

  try {
    await withClient(url, async (client) => {
      try {
        await installCommandCandidate(client, schema);
        await client.query("BEGIN");
        await client.query(
          `INSERT INTO ${s}.resources (tenant_id, id, kind, name, created_at, updated_at)
           VALUES ('a', 'r', 'person', 'Host', $1, $1),
                  ('a', 'z', 'room', 'Room', $1, $1)`,
          [createdAt],
        );
        await client.query(
          `INSERT INTO ${s}.booking_types
             (tenant_id, id, name, duration_minutes, created_at, updated_at)
           VALUES ('a', 'bt', 'Visit', 30, $1, $1)`,
          [createdAt],
        );
        await client.query("COMMIT");

        await run(client, pool);
      } finally {
        // runCommandRace drains every session before this schema can be removed.
        await client.query("ROLLBACK");
        await client.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
      }
    });
  } finally {
    await pool.end();
  }
}

async function resetRound(client: Client): Promise<void> {
  await client.query(`DELETE FROM ${s}.idempotency_keys WHERE tenant_id = 'a'`);
  // Events deliberately have no cascading booking FK; each round must remove them explicitly.
  await client.query(`DELETE FROM ${s}.booking_events WHERE tenant_id = 'a'`);
  await client.query(`DELETE FROM ${s}.bookings WHERE tenant_id = 'a'`);
}

async function seedOriginal(client: Client): Promise<void> {
  const command = create("original");
  command.idempotency = null;

  expect(await executeRaceCommand(client, schema, command)).toEqual(success("original"));
}

function success(bookingId: string) {
  return { ok: true, replayed: false, bookingId, affected: 1 };
}

async function race(
  pool: Pool,
  commands: BookingCommand[],
  round: number,
): Promise<CommandResult[]> {
  const outcomes = await runCommandRace(pool, schema, commands);

  // SQLSTATEs (including 40P01, 40001, 23P01 and timeout) must never escape the function.
  expect(
    outcomes.filter((outcome) => outcome.result === null),
    `round ${round}`,
  ).toEqual([]);

  return outcomes.map((outcome) => {
    if (outcome.result === null) throw outcome.error;

    return outcome.result;
  });
}

async function counts(client: Client) {
  const result = await client.query(`SELECT
    (SELECT count(*)::int FROM ${s}.bookings WHERE tenant_id = 'a') AS bookings,
    (SELECT count(*)::int FROM ${s}.allocations WHERE tenant_id = 'a') AS allocations,
    (SELECT count(*)::int FROM ${s}.attendees WHERE tenant_id = 'a') AS attendees,
    (SELECT count(*)::int FROM ${s}.booking_events WHERE tenant_id = 'a') AS events,
    (SELECT count(*)::int FROM ${s}.idempotency_keys WHERE tenant_id = 'a') AS claims`);

  return result.rows;
}

async function allocationRows(client: Client) {
  const result = await client.query<AllocationRow>(`SELECT id, resource_id, booking_id, blocking,
    starts_at::text, ends_at::text
    FROM ${s}.allocations
    WHERE tenant_id = 'a'
    ORDER BY booking_id, resource_id COLLATE "C"`);

  return result.rows;
}

async function snapshot(client: Client) {
  const result = await client.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(b) ORDER BY id) FROM ${s}.bookings b WHERE tenant_id = 'a') AS bookings,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM ${s}.allocations a WHERE tenant_id = 'a') AS allocations,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY id) FROM ${s}.attendees a WHERE tenant_id = 'a') AS attendees,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM ${s}.booking_events e WHERE tenant_id = 'a') AS events,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY scope, key) FROM ${s}.idempotency_keys i WHERE tenant_id = 'a') AS claims`);

  return result.rows;
}

async function expectWinningUpdate(
  client: Client,
  winner: Reschedule | SetStatus,
  originalAllocationIds: string[],
): Promise<void> {
  const cancelled = winner.type === "booking.setStatus";
  const expectedStart = cancelled ? startsAt : winner.startsAt;
  const expectedEnd = cancelled ? endsAt : winner.endsAt;
  const booking = await client.query(
    `SELECT id, version, status, starts_at = $1::timestamptz AS start_matches,
       ends_at = $2::timestamptz AS end_matches,
       updated_at = $3::timestamptz AS updated_matches
     FROM ${s}.bookings WHERE tenant_id = 'a'`,
    [expectedStart, expectedEnd, eventAt],
  );

  expect(booking.rows).toEqual([
    {
      id: "original",
      version: 2,
      status: cancelled ? "cancelled" : "confirmed",
      start_matches: true,
      end_matches: true,
      updated_matches: true,
    },
  ]);
  const after = await allocationRows(client);
  expect(after.map((row) => row.id)).toEqual(originalAllocationIds);
  expect(after.map((row) => row.blocking)).toEqual([!cancelled, !cancelled]);
  expect(
    (
      await client.query(
        `SELECT resource_id, starts_at = $1::timestamptz AS start_matches,
           ends_at = $2::timestamptz AS end_matches
         FROM ${s}.allocations WHERE tenant_id = 'a' ORDER BY resource_id`,
        [expectedStart, expectedEnd],
      )
    ).rows,
  ).toEqual(
    ["r", "z"].map((resource_id) => ({
      resource_id,
      start_matches: true,
      end_matches: true,
    })),
  );
  expect(await counts(client)).toEqual([
    { bookings: 1, allocations: 2, attendees: 1, events: 2, claims: 1 },
  ]);
  expect(
    (
      await client.query(`SELECT id FROM ${s}.booking_events
        WHERE tenant_id = 'a' AND id <> 'original:created'`)
    ).rows,
  ).toEqual([{ id: winner.event.id }]);
}

// PRD 09 US012 / draft US001i; ADR-0003/0010/0011/0015; I1–I4/I8 and R1–R4.
// These fixtures are authored here.
describe("real PostgreSQL command concurrency and rollback", () => {
  it("N5, C39/D7: 20 overlapping multi-resource creates commit one winner with opposite input orders", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        const commands = Array.from({ length: contenders }, (_, index) => {
          const command = create(`race-${index}`, index % 2 ? ["z", "r"] : ["r", "z"]);

          // Different starts and ends still overlap every contender, not just identical slots.
          if (index % 2) {
            command.booking.startsAt = "2026-02-10T09:15:00.000Z";
            command.booking.endsAt = "2026-02-10T09:45:00.000Z";
            command.booking.allocations = allocations(
              ["z", "r"],
              command.booking.startsAt,
              command.booking.endsAt,
            );
          }

          return command;
        });
        const results = await race(pool, commands, round);
        const winners = results.filter((result) => result.ok);

        expect(winners, `round ${round}`).toHaveLength(1);
        const winner = winners[0]!;
        expect(winner).toEqual(success(winner.bookingId!));
        expect(results.filter((result) => !result.ok)).toEqual(
          Array.from({ length: contenders - 1 }, () => ({ ok: false, reason: "conflict" })),
        );
        expect(await counts(client)).toEqual([
          { bookings: 1, allocations: 2, attendees: 1, events: 1, claims: 1 },
        ]);
        expect((await allocationRows(client)).map((row) => row.booking_id)).toEqual([
          winner.bookingId,
          winner.bookingId,
        ]);
        expect(
          (await client.query(`SELECT booking_id FROM ${s}.idempotency_keys WHERE tenant_id = 'a'`))
            .rows,
        ).toEqual([{ booking_id: winner.bookingId }]);
      }
    });
  }, 300_000);

  it("I8/R4: 20 simultaneous same-key creates commit once and return 19 replays", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        const command = create("same-key");
        const results = await race(
          pool,
          Array.from({ length: contenders }, () => command),
          round,
        );

        expect(results.filter((result) => result.ok && !result.replayed)).toEqual([
          success("same-key"),
        ]);
        expect(results.filter((result) => result.ok && result.replayed)).toEqual(
          Array.from({ length: contenders - 1 }, () => ({
            ...success("same-key"),
            replayed: true,
            affected: 0,
          })),
        );
        expect(await counts(client)).toEqual([
          { bookings: 1, allocations: 2, attendees: 1, events: 1, claims: 1 },
        ]);
      }
    });
  }, 300_000);

  it.each([false, true])(
    "N6/D8: competing self-overlap reschedules (include cancellation: %s) increment one version",
    async (includeCancellation) => {
      await withCandidate(async (client, pool) => {
        for (let round = 0; round < rounds; round++) {
          await resetRound(client);
          await seedOriginal(client);
          const before = await allocationRows(client);
          const commands = Array.from({ length: contenders }, (_, index) => {
            if (includeCancellation && index % 2) {
              return setStatus(`cancel-${index}`, "cancelled", 1);
            }

            return reschedule(`move-${index}`, Boolean(index % 2));
          });
          const results = await race(pool, commands, round);

          expect(results.filter((result) => result.ok)).toEqual([success("original")]);
          expect(results.filter((result) => !result.ok)).toEqual(
            Array.from({ length: contenders - 1 }, () => ({
              ok: false,
              reason: "version_mismatch",
            })),
          );
          const winner = commands[results.findIndex((result) => result.ok)]!;
          await expectWinningUpdate(
            client,
            winner,
            before.map((row) => row.id),
          );
        }
      });
    },
    300_000,
  );

  it("N7/R2: reactivation races rebooking without double booking or partial blocking flags", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        await seedOriginal(client);
        const cancel = setStatus("cancel", "cancelled", 1);
        cancel.idempotency = null;
        expect(await executeRaceCommand(client, schema, cancel)).toEqual(success("original"));
        const before = await allocationRows(client);
        const commands: BookingCommand[] = [setStatus("reactivate", "confirmed", 2)];

        for (let index = 1; index < contenders; index++) {
          commands.push(create(`replacement-${index}`, index % 2 ? ["z", "r"] : ["r", "z"]));
        }

        const results = await race(pool, commands, round);
        const winners = results.filter((result) => result.ok);
        expect(winners, `round ${round}`).toHaveLength(1);
        expect(results.filter((result) => !result.ok)).toEqual(
          Array.from({ length: contenders - 1 }, () => ({ ok: false, reason: "conflict" })),
        );
        const winnerId = winners[0]!.bookingId!;
        const reactivated = winnerId === "original";
        expect(winners).toEqual([success(winnerId)]);
        expect(
          (
            await client.query(`SELECT status, version, cancelled_at IS NULL AS cancellation_is_null
              FROM ${s}.bookings WHERE tenant_id = 'a' AND id = 'original'`)
          ).rows,
        ).toEqual([
          {
            status: reactivated ? "confirmed" : "cancelled",
            version: reactivated ? 3 : 2,
            cancellation_is_null: reactivated,
          },
        ]);
        const after = await allocationRows(client);
        expect(after.filter((row) => row.booking_id === "original").map((row) => row.id)).toEqual(
          before.map((row) => row.id),
        );
        expect(after.filter((row) => row.blocking).map((row) => row.booking_id)).toEqual([
          winnerId,
          winnerId,
        ]);
        expect(await counts(client)).toEqual([
          {
            bookings: reactivated ? 1 : 2,
            allocations: reactivated ? 2 : 4,
            attendees: reactivated ? 1 : 2,
            events: 3,
            claims: 1,
          },
        ]);
      }
    });
  }, 300_000);

  it("R3: a conflict on the second resource rolls back every contender's first allocation and claim", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        const blocker = create("blocker", ["z"]);
        blocker.idempotency = null;
        expect(await executeRaceCommand(client, schema, blocker)).toEqual(success("blocker"));
        const before = await snapshot(client);
        const commands = Array.from({ length: contenders }, (_, index) =>
          create(`loser-${index}`, index % 2 ? ["z", "r"] : ["r", "z"]),
        );
        const results = await race(pool, commands, round);

        expect(results).toEqual(
          Array.from({ length: contenders }, () => ({ ok: false, reason: "conflict" })),
        );
        expect(await snapshot(client)).toEqual(before);

        // Failed claims remain reusable, including after the caller commits the failure.
        await resetRound(client);
        expect(await executeRaceCommand(client, schema, commands[0]!)).toEqual(success("loser-0"));
      }
    });
  }, 300_000);
});

async function seedMovingBooking(client: Client, id: string, index: number): Promise<void> {
  const command = create(id);
  const start = `2026-03-${String(index + 1).padStart(2, "0")}T09:00:00.000Z`;
  const end = `2026-03-${String(index + 1).padStart(2, "0")}T09:30:00.000Z`;
  command.idempotency = null;
  command.booking.startsAt = start;
  command.booking.endsAt = end;
  command.booking.allocations = allocations(["r", "z"], start, end);

  expect(await executeRaceCommand(client, schema, command)).toEqual(success(id));
}

function moveToFreeSlot(id: string, reverse: boolean): Reschedule {
  const command = reschedule(`${id}:move`, reverse);
  command.bookingId = id;
  command.event.bookingId = id;
  command.startsAt = startsAt;
  command.endsAt = endsAt;
  command.allocations = allocations(reverse ? ["z", "r"] : ["r", "z"]);

  return command;
}

async function expectOneSlotWinner(client: Client, results: CommandResult[]): Promise<void> {
  const winners = results.filter((result) => result.ok);
  expect(winners).toHaveLength(1);
  const winnerId = winners[0]!.bookingId!;
  expect(winners).toEqual([success(winnerId)]);
  expect(results.filter((result) => !result.ok)).toEqual(
    Array.from({ length: results.length - 1 }, () => ({ ok: false, reason: "conflict" })),
  );

  const blocking = await client.query(
    `SELECT booking_id, resource_id
     FROM ${s}.allocations
     WHERE tenant_id = 'a'
       AND blocking
       AND tstzrange(blocked_starts_at, blocked_ends_at, '[)')
         && tstzrange($1::timestamptz, $2::timestamptz, '[)')
     ORDER BY resource_id`,
    [startsAt, endsAt],
  );
  expect(blocking.rows).toEqual([
    { booking_id: winnerId, resource_id: "r" },
    { booking_id: winnerId, resource_id: "z" },
  ]);

  const overlaps = await client.query(
    `SELECT a.id, b.id
     FROM ${s}.allocations a
     JOIN ${s}.allocations b
       ON b.tenant_id = a.tenant_id
       AND b.resource_id = a.resource_id
       AND b.id > a.id
       AND tstzrange(b.blocked_starts_at, b.blocked_ends_at, '[)')
         && tstzrange(a.blocked_starts_at, a.blocked_ends_at, '[)')
     WHERE a.tenant_id = 'a'
       AND a.blocking
       AND b.blocking`,
  );
  expect(overlaps.rows).toEqual([]);

  const claims = await client.query(
    `SELECT booking_id FROM ${s}.idempotency_keys WHERE tenant_id = 'a'`,
  );
  expect(claims.rows).toEqual([{ booking_id: winnerId }]);
}

// PC9 / ADR-0015 / I2–I4: different booking rows must share resource serialization.
describe("review regressions for distinct booking command races", () => {
  it("PC9: two different bookings rescheduled into one free slot have exactly one winner", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        await seedMovingBooking(client, "first", 0);
        await seedMovingBooking(client, "second", 1);

        const commands = [moveToFreeSlot("first", false), moveToFreeSlot("second", true)];
        const results = await race(pool, commands, round);
        await expectOneSlotWinner(client, results);
        expect(await counts(client)).toEqual([
          { bookings: 2, allocations: 4, attendees: 2, events: 3, claims: 1 },
        ]);
      }
    });
  }, 300_000);

  it("PC9: mixed creates, reschedules and reactivations have one blocking winner without deadlock", async () => {
    await withCandidate(async (client, pool) => {
      for (let round = 0; round < rounds; round++) {
        await resetRound(client);
        const commands: BookingCommand[] = [];
        let seeded = 0;

        for (let index = 0; index < contenders; index++) {
          const id = `mixed-${index}`;

          if (index % 3 === 0) {
            commands.push(create(id, index % 2 ? ["z", "r"] : ["r", "z"]));
          } else if (index % 3 === 1) {
            await seedMovingBooking(client, id, index);
            seeded++;
            commands.push(moveToFreeSlot(id, index % 2 === 0));
          } else {
            const cancelled = create(id);
            cancelled.idempotency = null;
            cancelled.booking.status = "cancelled";
            cancelled.booking.cancellation = { at: eventAt, reason: "Cancelled" };
            expect(await executeRaceCommand(client, schema, cancelled)).toEqual(success(id));
            seeded++;

            const reactivate = setStatus(`${id}:reactivate`, "confirmed", 1);
            reactivate.bookingId = id;
            reactivate.event.bookingId = id;
            commands.push(reactivate);
          }
        }

        const results = await race(pool, commands, round);
        await expectOneSlotWinner(client, results);
        const winnerIndex = results.findIndex((result) => result.ok);
        const created = commands[winnerIndex]!.type === "booking.create";
        const bookings = seeded + (created ? 1 : 0);
        expect(await counts(client)).toEqual([
          {
            bookings,
            allocations: bookings * 2,
            attendees: bookings,
            events: seeded + 1,
            claims: 1,
          },
        ]);
      }
    });
  }, 300_000);
});
