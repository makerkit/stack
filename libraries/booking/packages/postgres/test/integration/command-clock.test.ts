import { randomUUID } from "node:crypto";
import { createBooking } from "@makerkit/booking";
import { postgresAdapter } from "@makerkit/booking-postgres";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { fakeClock } from "@makerkit/stack-kit/testing";
import type { FakeClock } from "@makerkit/stack-kit/testing";
import { Pool, type PoolClient } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { readCommandCandidate } from "../helpers/install-command-candidate.ts";
import { migrate } from "../helpers/session.ts";

async function withInstall(run: (pool: Pool, schema: string) => Promise<void>): Promise<void> {
  const url = await getWorkerDatabaseUrl(inject);
  const schema = `Clock_${randomUUID().replaceAll("-", "")}`;
  const pool = new Pool({ connectionString: url, max: 2 });
  try {
    await withClient(url, (client) => migrate({ client, schema }));
    await run(pool, schema);
  } finally {
    await pool.end();
    await withClient(url, (client) =>
      client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`),
    );
  }
}

/** One room open 09:00–12:00 UTC on `day`, served by a service and adapter sharing `clock`. */
async function openRoom(pool: Pool, schema: string, clock: FakeClock, day: string) {
  const adapter = postgresAdapter(fromPg(pool), { schema, clock });
  const client = createBooking({ adapter, clock }).forTenant("tenant");
  const room = await client.resources.create({ kind: "room", name: "Studio" });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: day, intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const type = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: room.id }],
  });
  return { client, adapter, bookingTypeId: type.id, room };
}

/** Let the reader reach its storage lock on the second connection before committing the writer. */
async function whileLocked<T>(
  pool: Pool,
  lock: (transaction: PoolClient) => Promise<void>,
  operation: () => Promise<T>,
  beforeCommit?: (writer: PoolClient) => void | Promise<void>,
): Promise<T> {
  const writer = await pool.connect();
  let result: Promise<T>;
  try {
    const waiter = (await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!
      .pid;
    await writer.query("BEGIN");
    await lock(writer);
    result = operation();
    void result.catch(() => {});
    await expect
      .poll(async () => {
        const { rows } = await writer.query<{ waiting: boolean }>(
          "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting",
          [waiter],
        );
        return rows[0]!.waiting;
      })
      .toBe(true);
    await beforeCommit?.(writer);
    await writer.query("COMMIT");
  } catch (error) {
    await writer.query("ROLLBACK");
    throw error;
  } finally {
    writer.release();
  }
  return result;
}

describe("final storage decisions", () => {
  it.each(["confirm", "approve"] as const)(
    "checks database time again after %s waits to publish its event",
    async (action) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:59:59.999Z");
        const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
        const input = { bookingTypeId, startsAt: "2099-01-02T09:00:00Z" };
        if (action === "approve") {
          await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
        }
        const initial =
          action === "approve"
            ? await client.bookings.create(input)
            : await client.bookings.hold({ ...input, ttlMinutes: 2 });

        // A sequence is visible to an in-flight statement, like clock_timestamp().
        // Only advance it after observing the wait on the event counter.
        const table = quoteIdent(schema);
        await pool.query(`CREATE SEQUENCE ${table}.clock_tick`);
        await pool.query(
          readCommandCandidate()
            .replaceAll("__BOOKING_SCHEMA__", table)
            .replaceAll(
              "clock_timestamp()",
              `(CASE WHEN (SELECT is_called FROM ${table}.clock_tick)
            THEN TIMESTAMPTZ '2099-01-02T09:00:00Z' ELSE TIMESTAMPTZ '2099-01-02T08:59:59.999Z' END)`,
            ),
        );
        const adapter = postgresAdapter(fromPg(pool), { schema });
        const native = createBooking({ adapter, clock }).forTenant("tenant");
        await expect(
          whileLocked(
            pool,
            async (writer) => {
              await writer.query(
                `SELECT * FROM ${table}.booking_event_heads WHERE tenant_id='tenant' FOR UPDATE`,
              );
            },
            () => native.bookings[action]({ id: initial.id, idempotencyKey: "waited" }),
            async (writer) => {
              await writer.query(`SELECT nextval('${table}.clock_tick')`);
            },
          ),
        ).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
          details: { reason: action === "approve" ? "approval_expired" : "hold_expired" },
        });
        expect(await client.bookings.get({ id: initial.id })).toEqual(initial);
        const counts =
          await pool.query(`SELECT (SELECT count(*)::int FROM ${table}.booking_events) AS events,
          (SELECT count(*)::int FROM ${table}.idempotency_keys) AS claims`);
        expect(counts.rows).toEqual([{ events: 1, claims: 0 }]);
      });
    },
  );

  it("rolls back a write if the final clock reading exceeds the supported years", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00Z");
      const { bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      let samples = 0;
      const storage = {
        now: () => (++samples === 1 ? clock.now() : new Date("+010000-01-01T00:00:00Z")),
      };
      const adapter = postgresAdapter(fromPg(pool), { schema, clock: storage });
      const client = createBooking({ adapter, clock }).forTenant("tenant");
      await expect(
        client.bookings.create({ bookingTypeId, startsAt: "2099-01-02T09:00:00Z" }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "invalid_clock" } });
      expect((await client.bookings.list()).items).toEqual([]);
    });
  });

  it("refuses schedule update time overflow before storing an unreadable timestamp", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("9999-12-31T23:59:59.999Z");
      const adapter = postgresAdapter(fromPg(pool), { schema, clock });
      const client = createBooking({ adapter, clock }).forTenant("tenant");
      const schedule = await client.schedules.create({
        name: "At limit",
        timeZone: "UTC",
        rules: [],
      });
      const id = schedule.id;
      await expect(client.schedules.setOverrides({ id, overrides: [] })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range" },
      });
      await expect(
        adapter.execute({
          type: "schedule.setOverrides",
          tenantId: "tenant",
          scheduleId: id,
          updatedAt: schedule.updatedAt,
          overrides: [],
        }),
      ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      await expect(
        adapter.execute({ type: "schedule.upsert", tenantId: "tenant", schedule }),
      ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
      expect(await client.schedules.get({ id })).toEqual(schedule);
    });
  });

  it("rolls back every occurrence if publication waits past the first approval window", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:59:59.999Z");
      const { client, bookingTypeId, room } = await openRoom(pool, schema, clock, "2099-01-02");
      const resource = await client.resources.get({ id: room.id });
      await client.schedules.setOverrides({
        id: resource.defaultScheduleId!,
        overrides: [{ date: "2099-01-03", intervals: [{ start: "09:00", end: "12:00" }] }],
      });
      await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
      const startsAt = "2099-01-02T09:00:00Z";
      const table = quoteIdent(schema);
      await pool.query(
        `INSERT INTO ${table}.booking_event_heads (tenant_id,last_position) VALUES ('tenant',1)`,
      );
      await expect(
        whileLocked(
          pool,
          async (writer) => {
            await writer.query(
              `SELECT * FROM ${table}.booking_event_heads WHERE tenant_id='tenant' FOR UPDATE`,
            );
          },
          () =>
            client.bookings.createRecurring({
              bookingTypeId,
              startsAt,
              idempotencyKey: "series",
              recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
            }),
          () => clock.set(startsAt),
        ),
      ).rejects.toMatchObject({ code: "MIN_NOTICE_VIOLATION" });
      expect((await client.bookings.list()).items).toEqual([]);
      const counts =
        await pool.query(`SELECT (SELECT count(*)::int FROM ${table}.booking_events) AS events,
        (SELECT count(*)::int FROM ${table}.booking_events_pending) AS pending,
        (SELECT count(*)::int FROM ${table}.idempotency_keys) AS claims`);
      expect(counts.rows).toEqual([{ events: 0, pending: 0, claims: 0 }]);
    });
  });
});

describe("configuration and admission decisions after lock waits", () => {
  it("preserves a schedule edited while deletion was waiting", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00Z");
      const { client } = await openRoom(pool, schema, clock, "2099-01-02");
      const { id } = await client.schedules.create({ name: "Shared", timeZone: "UTC", rules: [] });
      await expect(
        whileLocked(
          pool,
          async (writer) => {
            await writer.query(
              `UPDATE ${quoteIdent(schema)}.schedules SET name = 'Edited', version = version + 1
            WHERE tenant_id = 'tenant' AND id = $1`,
              [id],
            );
          },
          () => client.schedules.delete({ id }),
        ),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
      expect(await client.schedules.get({ id })).toMatchObject({ name: "Edited", version: 2 });
    });
  });

  it.each([true, false])(
    "refuses a concurrently archived resource (explicit schedule %s)",
    async (explicit) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:55:00Z");
        const { client, room } = await openRoom(pool, schema, clock, "2099-01-02");
        const shared = await client.schedules.create({
          name: "Shared",
          timeZone: "UTC",
          rules: [],
        });
        await expect(
          whileLocked(
            pool,
            async (writer) => {
              await writer.query(
                `UPDATE ${quoteIdent(schema)}.resources SET archived_at = created_at, version = version + 1
            WHERE tenant_id = 'tenant' AND id = $1`,
                [room.id],
              );
            },
            () =>
              client.bookingTypes.create({
                name: "Other",
                durationMinutes: 30,
                assignments: [
                  { resourceId: room.id, ...(explicit ? { scheduleId: shared.id } : {}) },
                ],
              }),
          ),
        ).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "entity_archived" },
        });
        expect((await client.bookingTypes.list()).items).toHaveLength(1);
      });
    },
  );

  it.each(["create", "cancel", "reschedule", "notice"] as const)(
    "refuses %s if waiting for a write lock crosses the cutoff",
    async (action) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:59:59.999Z");
        const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
        const startsAt = "2099-01-02T09:00:00Z";
        const later = "2099-01-02T10:00:00Z";
        const editing = action === "cancel" || action === "reschedule";
        const initial = editing
          ? await client.bookings.create({ bookingTypeId, startsAt })
          : undefined;
        if (action === "notice")
          await client.bookingTypes.update({ id: bookingTypeId, minNoticeMinutes: 60 });
        const operation = () => {
          const idempotencyKey = "waited";
          if (action === "cancel")
            return client.bookings.cancel({ id: initial!.id, idempotencyKey });
          if (action === "reschedule") {
            return client.bookings.reschedule({ id: initial!.id, startsAt: later, idempotencyKey });
          }
          return client.bookings.create({
            bookingTypeId,
            startsAt: action === "notice" ? later : startsAt,
            idempotencyKey,
          });
        };
        const table = quoteIdent(schema);
        await expect(
          whileLocked(
            pool,
            async (writer) => {
              await writer.query(
                `SELECT id FROM ${table}.booking_types
            WHERE tenant_id = 'tenant' AND id = $1 FOR UPDATE`,
                [bookingTypeId],
              );
            },
            operation,
            () => clock.set(editing ? startsAt : "2099-01-02T09:00:00.001Z"),
          ),
        ).rejects.toMatchObject(
          editing
            ? { code: "INVALID_TRANSITION", details: { reason: "booking_started" } }
            : { code: "MIN_NOTICE_VIOLATION", details: { reason: "min_notice" } },
        );
        expect((await client.bookings.list()).items).toEqual(initial ? [initial] : []);
        expect((await pool.query(`SELECT key FROM ${table}.idempotency_keys`)).rows).toEqual([]);
      });
    },
  );

  it("refuses a query-only historical award and rolls back a failed cursor restore", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T11:00:00Z");
      const { client, room, bookingTypeId, adapter } = await openRoom(
        pool,
        schema,
        clock,
        "2099-01-02",
      );
      await client.bookingTypes.update({ id: bookingTypeId, assignmentStrategy: "round-robin" });
      const executor = fromPg(pool);
      const queryOnly = postgresAdapter({ query: executor.query.bind(executor) }, { schema });
      const caller = createBooking({ adapter: queryOnly, clock }).forTenant("tenant").staff();
      const request = {
        bookingTypeId,
        resourceId: room.id,
        startsAt: "2099-01-02T09:00:00Z",
        idempotencyKey: "past",
      };
      const options = { placement: "manual", allowEnded: true } as const;
      const unsupported = {
        code: "VALIDATION_FAILED",
        details: { reason: "unsupported_assignment_strategy" },
      };
      await expect(caller.availability.check(request, options)).rejects.toMatchObject(unsupported);
      await expect(caller.bookings.create(request, options)).rejects.toMatchObject(unsupported);

      // Simulate a database that suppresses just the write restoring the empty cursor.
      const table = quoteIdent(schema);
      await pool.query(`CREATE FUNCTION ${table}.skip_restore() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NULL; END $$;
        CREATE TRIGGER skip_restore BEFORE UPDATE ON ${table}.booking_types
        FOR EACH ROW WHEN (OLD.last_awarded_resource_id IS NOT NULL AND NEW.last_awarded_resource_id IS NULL)
        EXECUTE FUNCTION ${table}.skip_restore()`);
      await expect(client.staff().bookings.create(request, options)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      expect((await client.bookings.list()).items).toEqual([]);
      expect(
        await adapter.read.idempotency.find({
          tenantId: "tenant",
          scope: "bookings.create",
          key: "past",
        }),
      ).toBeNull();
      expect((await pool.query(`SELECT id FROM ${table}.booking_events`)).rows).toEqual([]);
      await pool.query(`DROP TRIGGER skip_restore ON ${table}.booking_types`);
      const recorded = await client.staff().bookings.create(request, options);
      expect(recorded.allocations[0]?.resourceId).toBe(room.id);
    });
  });

  it("refuses manual writes without a rollback boundary when the clock is injected", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:50:00Z");
      const { bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      const executor = fromPg(pool);
      const adapter = postgresAdapter({ query: executor.query.bind(executor) }, { schema, clock });
      const client = createBooking({ adapter, clock }).forTenant("tenant");
      const staff = client.staff();
      const input = { bookingTypeId, startsAt: "2099-01-02T08:45:00Z" };
      const refusal = { code: "VALIDATION_FAILED", details: { reason: "transaction_unsupported" } };
      await expect(staff.bookings.create(input, { placement: "manual" })).rejects.toMatchObject(
        refusal,
      );
      const original = await client.bookings.create({
        bookingTypeId,
        startsAt: "2099-01-02T10:00:00Z",
      });
      await expect(
        staff.bookings.reschedule(
          { id: original.id, startsAt: input.startsAt },
          { placement: "manual" },
        ),
      ).rejects.toMatchObject(refusal);
      expect((await client.bookings.list()).items).toEqual([original]);

      // PostgreSQL samples its own clock under the lock, even on a query-only connection.
      const databaseClock = postgresAdapter({ query: executor.query.bind(executor) }, { schema });
      const live = createBooking({ adapter: databaseClock }).forTenant("tenant");
      await expect(
        live
          .staff()
          .bookings.create(
            { bookingTypeId, startsAt: "2099-01-02T13:07:00Z" },
            { placement: "manual" },
          ),
      ).resolves.toMatchObject({ status: "confirmed" });
    });
  });

  it.each(["create", "reschedule"] as const)(
    "rolls back manual %s if publication waits until the requested interval ends",
    async (action) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:59:59.999Z");
        const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
        const table = quoteIdent(schema);
        const original =
          action === "reschedule"
            ? await client.bookings.create({ bookingTypeId, startsAt: "2099-01-02T10:00:00Z" })
            : undefined;
        if (!original) {
          await pool.query(
            `INSERT INTO ${table}.booking_event_heads (tenant_id,last_position) VALUES ('tenant',1)`,
          );
        }

        // Only the duration override keeps this walk-in in progress at dispatch.
        const input = { startsAt: "2099-01-02T08:15:00Z", idempotencyKey: "walk-in" };
        const options = { placement: "manual", policy: { durationMinutes: 45 } } as const;
        await expect(
          whileLocked(
            pool,
            async (writer) => {
              await writer.query(
                `SELECT * FROM ${table}.booking_event_heads WHERE tenant_id='tenant' FOR UPDATE`,
              );
            },
            () =>
              original
                ? client.staff().bookings.reschedule({ id: original.id, ...input }, options)
                : client.staff().bookings.create({ bookingTypeId, ...input }, options),
            () => clock.set("2099-01-02T09:00:00Z"),
          ),
        ).rejects.toMatchObject({
          code: "MIN_NOTICE_VIOLATION",
          details: { reason: "min_notice" },
        });
        expect((await client.bookings.list()).items).toEqual(original ? [original] : []);
        const counts = await pool.query(
          `SELECT (SELECT count(*)::int FROM ${table}.allocations) AS allocations,
                  (SELECT count(*)::int FROM ${table}.booking_events) AS events,
                  (SELECT count(*)::int FROM ${table}.booking_events_pending) AS pending,
                  (SELECT count(*)::int FROM ${table}.idempotency_keys) AS claims`,
        );
        const retained = original ? 1 : 0;
        expect(counts.rows).toEqual([
          { allocations: retained, events: retained, pending: 0, claims: 0 },
        ]);
      });
    },
  );

  it("allows publication after the end only with explicit permission and keeps historical quotas", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:59:59.999Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      await client.bookingTypes.update({ id: bookingTypeId, bookingLimits: { perDay: 1 } });
      const table = quoteIdent(schema);
      const staff = client.staff();
      const options = { placement: "manual", allowEnded: true } as const;
      const request = { bookingTypeId, startsAt: "2099-01-02T08:30:00Z", idempotencyKey: "past" };
      const recorded = await whileLocked(
        pool,
        async (writer) => {
          await writer.query(
            `SELECT id FROM ${table}.booking_types WHERE tenant_id = 'tenant' AND id = $1 FOR UPDATE`,
            [bookingTypeId],
          );
        },
        () => staff.bookings.create(request, options),
        () => clock.set("2099-01-02T09:00:00Z"),
      );
      expect(recorded).toMatchObject({ status: "confirmed", endsAt: "2099-01-02T09:00:00.000Z" });
      expect(await staff.bookings.create(request, options)).toEqual(recorded);
      const earlier = { bookingTypeId, startsAt: "2099-01-02T07:00:00Z" };
      await expect(staff.bookings.create(earlier, options)).rejects.toMatchObject({
        details: { reason: "booking_limit_reached" },
      });
      const corrected = await staff.bookings.reschedule(
        { id: recorded.id, startsAt: earlier.startsAt },
        { ...options, allowStarted: true, expectedVersion: recorded.version },
      );
      expect(corrected).toMatchObject({
        id: recorded.id,
        version: 2,
        endsAt: "2099-01-02T07:30:00.000Z",
      });
    });
  });

  it.each([false, true])(
    "rolls back a pending create when a lock wait consumes its approval window (allowEnded=%s)",
    async (allowEnded) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:59:59.999Z");
        const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
        await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
        const startsAt = "2099-01-02T09:00:00Z";
        const table = quoteIdent(schema);
        await expect(
          whileLocked(
            pool,
            async (writer) => {
              await writer.query(
                `SELECT id FROM ${table}.booking_types
          WHERE tenant_id = 'tenant' AND id = $1 FOR UPDATE`,
                [bookingTypeId],
              );
            },
            () => {
              const input = { bookingTypeId, startsAt, idempotencyKey: "waited" };
              return allowEnded
                ? client.staff().bookings.create(input, { placement: "manual", allowEnded })
                : client.bookings.create(input);
            },
            () => clock.set("2099-01-02T09:00:00.001Z"),
          ),
        ).rejects.toMatchObject({
          code: "INVALID_TRANSITION",
          details: { reason: "approval_expired" },
        });
        expect((await client.bookings.list()).items).toEqual([]);
        const counts = await pool.query(
          `SELECT (SELECT count(*)::int FROM ${table}.booking_events) AS events,
                (SELECT count(*)::int FROM ${table}.idempotency_keys) AS claims`,
        );
        expect(counts.rows).toEqual([{ events: 0, claims: 0 }]);
      });
    },
  );
});

describe("an injected clock decides storage time on PostgreSQL 14/16/18", () => {
  it("keeps a walk-in's identity and history through staff reschedule and cancellation", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:50:00Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      const walkIn = await client
        .staff()
        .bookings.create(
          { bookingTypeId, startsAt: "2099-01-02T08:15:00Z" },
          { placement: "manual", policy: { durationMinutes: 45 } },
        );
      expect(walkIn).toMatchObject({ status: "confirmed", endsAt: "2099-01-02T09:00:00.000Z" });

      const id = walkIn.id;
      const move = { id, startsAt: "2099-01-02T10:00:00.000Z" };
      const started = { code: "INVALID_TRANSITION", details: { reason: "booking_started" } };
      await expect(client.bookings.reschedule(move)).rejects.toMatchObject(started);
      const moved = await client.staff().bookings.reschedule(move, {
        allowStarted: true,
        expectedVersion: walkIn.version,
      });
      expect(moved).toMatchObject({ id, startsAt: move.startsAt, version: 2 });

      clock.set(move.startsAt);
      await expect(client.bookings.cancel({ id })).rejects.toMatchObject(started);
      const cancelled = await client
        .staff()
        .bookings.cancel({ id }, { allowStarted: true, expectedVersion: moved.version });
      expect(cancelled).toMatchObject({ id, status: "cancelled", version: 3 });
      expect((await client.bookings.history({ id })).events.map(({ type }) => type)).toEqual([
        "created",
        "rescheduled",
        "cancelled",
      ]);
    });
  });

  it("accepts and replays an idempotency key while the fake clock is behind the database", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2026-11-16T08:00:00.000Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2026-11-16");
      const request = { bookingTypeId, startsAt: "2026-11-16T09:00:00.000Z", idempotencyKey: "k" };

      const first = await client.bookings.create(request);
      expect(first).toMatchObject({ status: "confirmed" });
      await expect(client.bookings.create(request)).resolves.toMatchObject({ id: first.id });
    });
  });

  it("sets, confirms against and expires hold deadlines by the fake clock", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00.000Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");

      const late = await client.bookings.hold({
        bookingTypeId,
        startsAt: "2099-01-02T10:00:00.000Z",
        ttlMinutes: 2,
      });
      const early = await client.bookings.hold({
        bookingTypeId,
        startsAt: "2099-01-02T11:00:00.000Z",
        ttlMinutes: 2,
      });
      expect(late.holdExpiresAt).toBe("2099-01-02T08:57:00.000Z");

      clock.set("2099-01-02T08:56:59.999Z");
      await expect(client.bookings.confirm({ id: early.id })).resolves.toMatchObject({
        status: "confirmed",
      });
      expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 0 });

      clock.set("2099-01-02T08:57:00.000Z");
      await expect(client.bookings.confirm({ id: late.id })).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
        details: { reason: "hold_expired" },
      });
      expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 1 });
    });
  });

  it("frees an exclusive slot at the hold deadline and keeps the booking that takes it", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00.000Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      const slot = { bookingTypeId, startsAt: "2099-01-02T10:00:00.000Z" };
      const available = async () => (await client.availability.check(slot)).available;

      const hold = await client.bookings.hold({ ...slot, ttlMinutes: 1 });
      expect(await available()).toBe(false);
      await expect(client.bookings.create(slot)).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });

      clock.set("2099-01-02T08:56:00.000Z");
      expect(await available()).toBe(true);
      await expect(client.bookings.create(slot)).resolves.toMatchObject({ status: "confirmed" });
      expect((await client.bookings.get({ id: hold.id }))?.status).toBe("held");
      await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
        details: { reason: "hold_expired" },
      });

      // The sweep records the expiry of a hold whose slot now belongs to another booking.
      expect(await client.maintenance.expireHolds()).toEqual({ expired: 1 });
      expect((await client.bookings.get({ id: hold.id }))?.status).toBe("expired");
      expect(await available()).toBe(false);
      await expect(client.bookings.create(slot)).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });
    });
  });

  it("stops counting an overdue hold toward shared seats and the daily limit", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00.000Z");
      const { client } = await openRoom(pool, schema, clock, "2099-01-02");
      const hall = await client.resources.create({ kind: "room", name: "Hall", capacity: 3 });
      await client.schedules.create({
        resourceId: hall.id,
        isDefault: true,
        name: "Hours",
        timeZone: "UTC",
        rules: [],
        overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
      });
      const type = await client.bookingTypes.create({
        name: "Class",
        durationMinutes: 30,
        assignments: [{ resourceId: hall.id }],
        bookingLimits: { perDay: 1 },
      });
      const seats = { bookingTypeId: type.id, startsAt: "2099-01-02T10:00:00.000Z", seats: 2 };
      const hold = await client.bookings.hold({ ...seats, ttlMinutes: 1 });

      clock.set("2099-01-02T08:55:59.999Z");
      expect((await client.availability.check(seats)).available).toBe(false);
      await expect(client.bookings.create(seats)).rejects.toMatchObject({
        code: "SLOT_UNAVAILABLE",
      });

      // Two of three seats were held, and the hold was the day's one allowed booking.
      clock.set("2099-01-02T08:56:00.000Z");
      expect((await client.availability.check(seats)).available).toBe(true);
      await expect(client.bookings.create(seats)).resolves.toMatchObject({ status: "confirmed" });
      expect((await client.bookings.get({ id: hold.id }))?.status).toBe("held");
      expect(await client.maintenance.expireHolds()).toEqual({ expired: 1 });
    });
  });

  it("releases a hold when it is cancelled", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00.000Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      const slot = { bookingTypeId, startsAt: "2099-01-02T10:00:00.000Z" };
      const hold = await client.bookings.hold({ ...slot, ttlMinutes: 30 });

      const cancelled = await client.bookings.cancel({ id: hold.id, reason: "Checkout abandoned" });

      expect(cancelled).toMatchObject({
        status: "cancelled",
        version: 2,
        holdExpiresAt: hold.holdExpiresAt,
        cancellation: { reason: "Checkout abandoned" },
      });
      expect(
        (await client.bookings.history({ id: hold.id })).events.map(({ type }) => type),
      ).toEqual(["created", "cancelled"]);
      await expect(client.bookings.create(slot)).resolves.toMatchObject({ status: "confirmed" });
      await expect(client.bookings.confirm({ id: hold.id })).rejects.toMatchObject({
        code: "INVALID_TRANSITION",
      });

      clock.set("2099-01-02T09:30:00.000Z");
      expect(await client.maintenance.expireHolds()).toEqual({ expired: 0 });
    });
  });

  it("does not admit pending reservations through an executor that cannot approve them", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00Z");
      const { client, bookingTypeId } = await openRoom(pool, schema, clock, "2099-01-02");
      const executor = fromPg(pool);
      const adapter = postgresAdapter({ query: executor.query.bind(executor) }, { schema, clock });
      const caller = createBooking({ adapter, clock }).forTenant("tenant");
      const input = { bookingTypeId, startsAt: "2099-01-02T10:00:00Z" };
      await expect(caller.bookings.hold({ ...input, ttlMinutes: 2 })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "unsupported_holds" },
      });
      await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
      const unavailable = {
        code: "VALIDATION_FAILED",
        details: { reason: "unsupported_approvals" },
      };
      await expect(
        caller.availability.list({
          bookingTypeId,
          range: { from: input.startsAt, to: "2099-01-02T12:00:00Z" },
        }),
      ).rejects.toMatchObject(unavailable);
      await expect(caller.availability.check(input)).rejects.toMatchObject(unavailable);
      await expect(caller.bookings.create(input)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "unsupported_approvals" },
      });
      expect((await client.bookings.list()).items).toEqual([]);
    });
  });

  it.each(["confirm", "approve"] as const)(
    "rolls back a clocked %s that waited past its deadline, including the event and claim",
    async (action) => {
      await withInstall(async (pool, schema) => {
        const clock = fakeClock("2099-01-02T08:55:00Z");
        const { client, adapter, bookingTypeId } = await openRoom(
          pool,
          schema,
          clock,
          "2099-01-02",
        );
        const request = { bookingTypeId, startsAt: "2099-01-02T10:00:00Z" };
        if (action === "approve")
          await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
        const initial =
          action === "approve"
            ? await client.bookings.create(request)
            : await client.bookings.hold({ ...request, ttlMinutes: 2 });
        const deadline = initial.holdExpiresAt ?? initial.startsAt;
        const input = { id: initial.id, idempotencyKey: "decision" };
        const locker = await pool.connect();
        const waiter = (await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]!.pid;
        let decision: Promise<unknown> | undefined;
        try {
          await locker.query("BEGIN");
          await locker.query(
            `SELECT id FROM ${quoteIdent(schema)}.bookings WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
            ["tenant", initial.id],
          );
          // Exercise both an owned command and a joined savepoint. The caller can still commit after a refusal.
          decision =
            action === "confirm"
              ? client.bookings.confirm(input)
              : adapter.transaction!(async (transaction) => {
                  const result = await client.bookings
                    .approve(input, { transaction })
                    .catch((error: unknown) => error);
                  await transaction.query("SELECT 1", []);
                  return result;
                });
          void decision.catch(() => {});
          await expect
            .poll(
              async () =>
                (
                  await locker.query<{ waiting: boolean }>(
                    "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS waiting",
                    [waiter],
                  )
                ).rows[0]!.waiting,
            )
            .toBe(true);
          clock.set(deadline);
        } finally {
          await locker.query("ROLLBACK");
          locker.release();
        }
        const refusal = {
          code: "INVALID_TRANSITION",
          details: { reason: action === "confirm" ? "hold_expired" : "approval_expired" },
        };
        if (action === "confirm") await expect(decision).rejects.toMatchObject(refusal);
        else await expect(decision).resolves.toMatchObject(refusal);
        expect(await client.bookings.get({ id: initial.id })).toEqual(initial);
        const counts = await pool.query(
          `SELECT (SELECT count(*)::int FROM ${quoteIdent(schema)}.booking_events) AS events,
                  (SELECT count(*)::int FROM ${quoteIdent(schema)}.idempotency_keys) AS claims`,
        );
        expect(counts.rows).toEqual([{ events: 1, claims: 0 }]);
      });
    },
  );

  it("accepts purge commands with either clock on the initial schema", async () => {
    await withInstall(async (pool, schema) => {
      const clock = fakeClock("2099-01-02T08:55:00.000Z");
      for (const options of [{ schema, clock }, { schema }]) {
        const adapter = postgresAdapter(fromPg(pool), options);
        await expect(
          adapter.execute({
            type: "idempotency.purgeExpired",
            tenantId: "tenant",
            before: "2099-01-01T00:00:00.000Z",
          }),
        ).resolves.toMatchObject({ ok: true });
      }
    });
  });
});
