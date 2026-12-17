import { randomUUID } from "node:crypto";
import { createBooking } from "@makerkit/booking";
import type { BookingClient, CreateBookingTypeInput } from "@makerkit/booking";
import type { BookingAdapter } from "@makerkit/booking/adapter";
import { postgresAdapter } from "@makerkit/booking-postgres";
import {
  getWorkerDatabaseUrl,
  quoteIdent,
  withClient,
} from "@makerkit/booking-testing/integration";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { Pool } from "pg";
import { describe, expect, inject, it } from "vite-plus/test";
import { migrate } from "../helpers/session.ts";

interface Service {
  adapter: BookingAdapter<SqlExecutor>;
  client: BookingClient<SqlExecutor>;
}

/**
 * Runs `run` against a fresh schema with two services on independent single-connection
 * pools, so one can hold row locks while the other waits, plus an observer pool.
 */
async function withServices(
  run: (setup: { first: Service; second: Service; observer: Pool }) => Promise<void>,
): Promise<void> {
  const url = await getWorkerDatabaseUrl(inject);
  const schema = `Schedule_Required_${randomUUID().replaceAll("-", "")}`;
  const pools = [0, 1, 2].map(() => new Pool({ connectionString: url, max: 1 }));
  const [firstPool, secondPool, observer] = pools as [Pool, Pool, Pool];
  const service = (pool: Pool): Service => {
    const adapter = postgresAdapter(fromPg(pool), { schema });
    return { adapter, client: createBooking({ adapter }).forTenant("tenant") };
  };
  try {
    await withClient(url, (client) => migrate({ client, schema }));
    await run({ first: service(firstPool), second: service(secondPool), observer });
  } finally {
    await Promise.all(pools.map((pool) => pool.end()));
    await withClient(url, (client) =>
      client.query(`DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`),
    );
  }
}

async function roomWithHours(client: BookingClient<SqlExecutor>) {
  const room = await client.resources.create({ kind: "room", name: "Studio" });
  const hours = await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });
  return { room, hours };
}

/** Resolves once `pid` waits on a lock another backend holds. */
async function blocked(observer: Pool, pid: number): Promise<void> {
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
}

const visit = (resourceId: string): CreateBookingTypeInput => ({
  name: "Visit",
  durationMinutes: 30,
  assignments: [{ resourceId }],
});

const scheduleRequired = {
  code: "VALIDATION_FAILED",
  details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
};

describe("schedule_required when clearing a default schedule on PostgreSQL 14/16/18", () => {
  it("gives insert-only conflicts precedence over dependent assignments", async () => {
    await withServices(async ({ first: { client } }) => {
      const { room, hours } = await roomWithHours(client);
      await client.bookingTypes.create(visit(room.id));
      await expect(
        client.resources.create({ id: room.id, kind: "room", name: "Retry" }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "entity_exists" } });
      expect((await client.resources.get({ id: room.id })).defaultScheduleId).toBe(hours.id);
    });
  });

  it.each(["existing", "new"])(
    "protects the default on a concurrent %s resource upsert without a version",
    async (state) => {
      await withServices(async ({ first, second, observer }) => {
        const input = { id: "studio", kind: "room", name: "Studio" };
        if (state === "existing") await first.client.resources.create(input);
        const pid = (
          await second.adapter.transaction!((tx) =>
            tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []),
          )
        ).rows[0]!.pid;
        let pending: Promise<unknown> | undefined;
        const hours = await first.adapter.transaction!(async (transaction) => {
          const room =
            state === "new"
              ? await first.client.resources.create(input, { transaction })
              : await first.client.resources.get({ id: input.id }, { transaction });
          const schedule = await first.client.schedules.create(
            {
              resourceId: room.id,
              isDefault: true,
              name: "Hours",
              timeZone: "UTC",
              rules: [],
            },
            { transaction },
          );
          await first.client.bookingTypes.create(visit(room.id), { transaction });
          const { version: _version, ...resource } = room;
          pending = second.adapter.execute({
            type: "resource.upsert",
            tenantId: "tenant",
            resource,
          });
          void pending.catch(() => {});
          await blocked(observer, pid);
          return schedule;
        });
        await expect(pending).resolves.toEqual({ ok: false, reason: "conflict" });
        expect((await first.client.resources.get({ id: input.id })).defaultScheduleId).toBe(
          hours.id,
        );
      });
    },
  );

  it("maps the resource write's conflict to schedule_required in the service", async () => {
    await withServices(async ({ first: { adapter, client } }) => {
      const { room, hours } = await roomWithHours(client);
      const type = await client.bookingTypes.create({
        name: "Visit",
        durationMinutes: 30,
        assignments: [{ resourceId: room.id }],
      });

      await expect(
        client.resources.update({ id: room.id, defaultScheduleId: null }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "schedule_required", path: ["defaultScheduleId"] },
      });

      // The adapter reports the conflict without clearing the default.
      const current = await client.resources.get({ id: room.id });
      const { version, ...resource } = current;
      const clear = {
        type: "resource.upsert" as const,
        tenantId: "tenant",
        expectedVersion: version,
        resource: { ...resource, defaultScheduleId: null },
      };
      await expect(adapter.execute(clear)).resolves.toEqual({ ok: false, reason: "conflict" });
      expect((await client.resources.get({ id: room.id })).defaultScheduleId).toBe(hours.id);

      await client.bookingTypes.archive({ id: type.id });
      await expect(
        client.resources.update({ id: room.id, defaultScheduleId: null }),
      ).resolves.toMatchObject({ defaultScheduleId: null });
    });
  });

  it("refuses a booking type created while another transaction clears the default it relies on", async () => {
    await withServices(async ({ first, second, observer }) => {
      const { room } = await roomWithHours(first.client);
      const secondPid = (
        await second.adapter.transaction!((tx) =>
          tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid", []),
        )
      ).rows[0]!.pid;

      let create: Promise<unknown> | undefined;
      await first.adapter.transaction!(async (transaction) => {
        await first.client.resources.update(
          { id: room.id, defaultScheduleId: null },
          { transaction },
        );
        // The second service's checks still see the committed default; its write must wait
        // for this transaction's resource row lock and then observe the cleared default.
        create = second.client.bookingTypes.create(visit(room.id));
        void create.catch(() => {});
        await blocked(observer, secondPid);
      });

      await expect(create).rejects.toMatchObject(scheduleRequired);
      expect((await first.client.resources.get({ id: room.id })).defaultScheduleId).toBeNull();
      await expect(first.client.bookingTypes.list()).resolves.toMatchObject({ items: [] });
    });
  });

  it("aborts a REPEATABLE READ clear whose snapshot predates a booking type relying on the default", async () => {
    await withServices(async ({ first, second }) => {
      const { room, hours } = await roomWithHours(first.client);
      let attempts = 0;
      const clear = first.adapter.transaction!(async (transaction) => {
        attempts++;
        await transaction.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
        await transaction.query("SELECT 1", []);
        // Committed after this snapshot was taken, so only the type's row fence reveals it.
        if (attempts === 1) await second.client.bookingTypes.create(visit(room.id));
        await first.client.resources.update(
          { id: room.id, defaultScheduleId: null },
          { transaction },
        );
      });

      // The serialization failure retries the transaction, whose new snapshot sees the type.
      await expect(clear).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "schedule_required", path: ["defaultScheduleId"] },
      });
      expect(attempts).toBe(2);
      expect((await first.client.resources.get({ id: room.id })).defaultScheduleId).toBe(hours.id);
    });
  });

  it("retries a REPEATABLE READ booking after a committed edit of another type relying on the default", async () => {
    await withServices(async ({ first, second }) => {
      const { room } = await roomWithHours(first.client);
      const bookingWindow = { kind: "rolling", days: 3660 } as const;
      const booked = await first.client.bookingTypes.create({ ...visit(room.id), bookingWindow });
      const edited = await first.client.bookingTypes.create(visit(room.id));
      let attempts = 0;
      const booking = await first.adapter.transaction!(async (transaction) => {
        attempts++;
        await transaction.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", []);
        await transaction.query("SELECT 1", []);
        // The edit's fence writes a new version of the room's row after this snapshot, so the
        // booking's own resource fence fails with 40001 and the owned transaction retries.
        if (attempts === 1)
          await second.client.bookingTypes.update({ id: edited.id, name: "Renamed" });
        return first.client.bookings.create(
          { bookingTypeId: booked.id, startsAt: "2030-01-07T09:00:00.000Z" },
          { transaction },
        );
      });

      expect(booking).toMatchObject({ status: "confirmed" });
      expect(attempts).toBe(2);
    });
  });
});
