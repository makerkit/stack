import { expect, it } from "vite-plus/test";
import type { MigrationClient } from "./session.ts";
import { decodeCommandResult } from "../../src/internal/command-codec.ts";
import {
  insertOnlyCommands,
  insertOnlyHost,
  insertOnlyHostDefault,
} from "./insert-only-commands.ts";

type Fixture = (run: (client: MigrationClient) => Promise<void>) => Promise<void>;
const at = "2030-02-01T00:00:00.123Z";

/** Executes the SQL boundary without codec validation masking database regressions. */
export async function executeReview3(client: MigrationClient, command: object): Promise<unknown> {
  const { rows } = await client.query("SELECT booking.execute_command($1::jsonb) AS result", [
    JSON.stringify({ v: 1, ...command }),
  ]);
  return rows[0]?.result;
}

/** Fixed booking with reverse-sorted event IDs to expose timestamp tie ordering. */
export function review3Create(tenantId = "a", resourceId = "host") {
  const startsAt = "2030-02-10T09:00:00.000Z";
  const endsAt = "2030-02-10T09:30:00.000Z";
  return {
    type: "booking.create",
    tenantId,
    idempotency: null,
    booking: {
      id: "b",
      tenantId,
      bookingTypeId: "bt",
      status: "confirmed",
      version: 1,
      startsAt,
      endsAt,
      createdAt: at,
      updatedAt: at,
      cancellation: null,
      metadata: {},
      allocations: [
        { resourceId, startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt },
      ],
      attendees: [],
    },
    event: { id: "z", tenantId, bookingId: "b", type: "created", at, payload: {} },
  };
}

/** DEC013 nonconcurrent SQL regressions, run on PGlite and real PostgreSQL. */
export function review3MigrationSuite(fixture: Fixture): void {
  it.each([at, "2029-01-01T00:00:00.000Z"])(
    "WP1/WP2: causal history with command clock %s",
    async (clock) => {
      await fixture(async (client) => {
        await executeReview3(client, insertOnlyHost());
        await executeReview3(client, insertOnlyHostDefault());
        await executeReview3(client, insertOnlyCommands("bt")[2]!);
        const create = review3Create();
        expect(await executeReview3(client, create)).toMatchObject({ ok: true });
        const event = { ...create.event, at: clock };
        expect(
          await executeReview3(client, {
            type: "booking.reschedule",
            tenantId: "a",
            bookingId: "b",
            expectedVersion: 1,
            idempotency: null,
            startsAt: create.booking.startsAt,
            endsAt: create.booking.endsAt,
            allocations: create.booking.allocations,
            event: { ...event, id: "m", type: "rescheduled" },
          }),
        ).toMatchObject({ ok: true });
        expect(
          await executeReview3(client, {
            type: "booking.setStatus",
            tenantId: "a",
            bookingId: "b",
            expectedVersion: 2,
            idempotency: null,
            status: "cancelled",
            blocking: false,
            cancellation: { at: clock, reason: null },
            event: { ...event, id: "a", type: "cancelled" },
          }),
        ).toMatchObject({ ok: true });
        expect(
          (
            await client.query(`SELECT type, sequence,
        to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
        FROM booking.booking_events ORDER BY sequence`)
          ).rows,
        ).toEqual([
          { type: "created", sequence: 1, at },
          { type: "rescheduled", sequence: 2, at: "2030-02-01T00:00:00.124Z" },
          { type: "cancelled", sequence: 3, at: "2030-02-01T00:00:00.125Z" },
        ]);
        expect(
          (
            await client.query(
              `SELECT version, updated_at = cancelled_at AS cancellation_matches,
        updated_at = $1::timestamptz AS monotonic FROM booking.bookings`,
              ["2030-02-01T00:00:00.125Z"],
            )
          ).rows,
        ).toEqual([{ version: 3, cancellation_matches: true, monotonic: true }]);
        await expect(
          client.query(`INSERT INTO booking.booking_events
        (tenant_id, id, booking_id, type, payload, sequence)
        VALUES ('a', 'duplicate', 'b', 'created', '{}', 3)`),
        ).rejects.toMatchObject({ code: "23505" });
      });
    },
  );

  it("AV1: SQL rejects rolling windows above 3660 days", async () => {
    await fixture(async (client) => {
      await executeReview3(client, insertOnlyHost());
      await executeReview3(client, insertOnlyHostDefault());
      const command = insertOnlyCommands("bt")[2]!;
      if (command.type !== "bookingType.upsert") throw new Error("booking type fixture required");
      for (const days of [3661, 99_999_999]) {
        await expect(
          executeReview3(client, {
            ...command,
            bookingType: { ...command.bookingType, bookingWindow: { kind: "rolling", days } },
          }),
        ).rejects.toMatchObject({ code: "22023", message: "command_invalid" });
      }
      expect(
        await executeReview3(client, {
          ...command,
          bookingType: { ...command.bookingType, bookingWindow: { kind: "rolling", days: 3660 } },
        }),
      ).toMatchObject({ ok: true });
    });
  });

  it("RR4: expired idempotency returns a codec-mapped caller error without writes", async () => {
    await fixture(async (client) => {
      const command = review3Create();
      const result = await executeReview3(client, {
        ...command,
        idempotency: {
          scope: "create",
          key: "lagging",
          requestHash: "hash",
          expiresAt: "2000-01-01T00:00:00.000Z",
        },
      });
      expect(() => decodeCommandResult(result)).toThrowError(
        expect.objectContaining({
          code: "VALIDATION_FAILED",
          details: expect.objectContaining({ reason: "idempotency_clock_skew" }),
        }),
      );
      const equalExpiry = await client.query(
        `SELECT booking.execute_command(
        jsonb_set($1::jsonb, '{idempotency,expiresAt}', to_jsonb(to_char(
          statement_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
        )))
      ) AS result`,
        [
          JSON.stringify({
            v: 1,
            ...command,
            idempotency: {
              scope: "create",
              key: "equal",
              requestHash: "hash",
              expiresAt: at,
            },
          }),
        ],
      );
      expect(equalExpiry.rows[0]?.result).toEqual({ ok: false, reason: "idempotency_clock_skew" });

      expect(
        (await client.query("SELECT count(*)::int AS count FROM booking.idempotency_keys")).rows,
      ).toEqual([{ count: 0 }]);
    });
  });

  it("RR6: override updates require operation time and clamp a lagging clock", async () => {
    await fixture(async (client) => {
      await executeReview3(client, insertOnlyHost());
      const command = insertOnlyCommands("s")[1]!;
      await executeReview3(client, command);
      const override = {
        type: "schedule.setOverrides",
        tenantId: "a",
        scheduleId: "s",
        overrides: [],
      };
      await expect(executeReview3(client, override)).rejects.toMatchObject({ code: "22023" });
      expect(await executeReview3(client, { ...override, updatedAt: at })).toMatchObject({
        ok: true,
      });
      expect(
        await executeReview3(client, { ...override, updatedAt: "2020-01-01T00:00:00.000Z" }),
      ).toMatchObject({ ok: true });
      expect(
        (
          await client.query(
            `SELECT version, updated_at = $1::timestamptz AS exact
        FROM booking.schedules`,
            ["2030-02-01T00:00:00.124Z"],
          )
        ).rows,
      ).toEqual([{ version: 3, exact: true }]);
    });
  });
}
