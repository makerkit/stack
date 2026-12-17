import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { BookingError } from "@makerkit/booking-core";
import type { InstantInput } from "@makerkit/booking-core";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const now = "2026-11-17T00:00:00.000Z";
const expiry = "2026-11-18T00:00:00.000Z";

async function setup() {
  const adapter = memoryAdapter();
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date() },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("default");

  for (const tenantId of ["default", "other"]) {
    const scoped = client.forTenant(tenantId);
    await scoped.resources.create({ id: "resource", name: "Host", kind: "person", capacity: 2 });
    await scoped.schedules.create({
      name: "Hours",
      resourceId: "resource",
      isDefault: true,
      timeZone: "UTC",
      rules: [{ weekday: 5, start: "09:00", end: "11:00" }],
    });
    await scoped.bookingTypes.create({
      id: "type",
      name: "Visit",
      durationMinutes: 30,
      assignments: [{ resourceId: "resource" }],
    });
    await scoped.bookings.create({
      bookingTypeId: "type",
      startsAt: "2026-11-20T09:30:00Z",
      idempotencyKey: "retry",
    });
  }

  const find = (tenantId: string) =>
    adapter.read.idempotency.find({ tenantId, scope: "bookings.create", key: "retry" });

  return { adapter, client, find };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("US022 maintenance purge (ADR-0011, tenant and transaction isolation)", () => {
  it("keeps live keys replayable when a maintenance cutoff is in the future", async () => {
    const { client } = await setup();
    const [initial] = (await client.bookings.list()).items;
    expect(await client.maintenance.purgeExpiredIdempotencyKeys({ before: expiry })).toEqual({
      deletedCount: 0,
    });
    const replay = await client.bookings.create({
      bookingTypeId: "type",
      startsAt: "2026-11-20T09:30:00Z",
      idempotencyKey: "retry",
    });
    expect(replay.id).toBe(initial!.id);
    expect((await client.bookings.list()).items).toHaveLength(1);
  });

  it("normalizes the cutoff, includes exact expiry, and leaves later and other-tenant claims", async () => {
    const { adapter, client, find } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    expect(
      await client.maintenance.purgeExpiredIdempotencyKeys({
        before: "2026-11-17T23:59:59.999Z",
      }),
    ).toEqual({ deletedCount: 0 });
    expect(await find("default")).not.toBeNull();
    vi.setSystemTime(expiry);

    expect(
      await client.maintenance.purgeExpiredIdempotencyKeys({
        before: "2026-11-18T01:00:00+01:00",
      }),
    ).toEqual({ deletedCount: 1 });
    expect(execute).toHaveBeenLastCalledWith(
      {
        type: "idempotency.purgeExpired",
        tenantId: "default",
        before: expiry,
      },
      undefined,
    );
    expect(await find("default")).toBeNull();
    vi.setSystemTime(now);
    expect(await find("other")).not.toBeNull();
    vi.setSystemTime(expiry);
    expect(
      await client.forTenant("other").maintenance.purgeExpiredIdempotencyKeys({
        before: new Date(expiry),
      }),
    ).toEqual({ deletedCount: 1 });
    expect(await find("other")).toBeNull();
    expect(await client.maintenance.purgeExpiredIdempotencyKeys({ before: expiry })).toEqual({
      deletedCount: 0,
    });
  });

  it("uses a single operation clock sample for omitted input and omitted cutoff", async () => {
    const execute = vi.fn(fakeAdapter.execute.bind(fakeAdapter));
    const clock = vi.fn(() => new Date(expiry));
    const client = createBooking({
      adapter: { ...fakeAdapter, execute },
      clock: { now: clock },
    }).forTenant("default");
    for (const input of [undefined, {}]) {
      expect(await client.maintenance.purgeExpiredIdempotencyKeys(input)).toEqual({
        deletedCount: 0,
      });
      expect(execute).toHaveBeenLastCalledWith(
        {
          type: "idempotency.purgeExpired",
          tenantId: "default",
          before: expiry,
        },
        undefined,
      );
    }
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it("joins the caller transaction and restores purged claims on rollback", async () => {
    const { adapter, client, find } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    vi.setSystemTime(expiry);
    const failure = new Error("rollback");
    await expect(
      adapter.transaction!(async (transaction) => {
        expect(
          await client.maintenance.purgeExpiredIdempotencyKeys(
            { before: expiry },
            {
              transaction,
            },
          ),
        ).toEqual({ deletedCount: 1 });
        expect(execute).toHaveBeenLastCalledWith(
          {
            type: "idempotency.purgeExpired",
            tenantId: "default",
            before: expiry,
          },
          { transaction },
        );
        expect(
          await adapter.read.idempotency.find(
            {
              tenantId: "default",
              scope: "bookings.create",
              key: "retry",
            },
            { transaction },
          ),
        ).toBeNull();
        throw failure;
      }),
    ).rejects.toBe(failure);
    vi.setSystemTime(now);
    expect(await find("default")).not.toBeNull();
    expect(await find("other")).not.toBeNull();

    vi.setSystemTime(expiry);
    await adapter.transaction!(async (transaction) => {
      expect(
        await client.maintenance.purgeExpiredIdempotencyKeys(
          { before: expiry },
          {
            transaction,
          },
        ),
      ).toEqual({ deletedCount: 1 });
    });
    expect(await find("default")).toBeNull();
  });

  it("rejects invalid inputs, cutoffs, clocks and unsupported transactions before dispatch", async () => {
    const execute = vi.fn(fakeAdapter.execute.bind(fakeAdapter));
    const client = createBooking({
      adapter: { ...fakeAdapter, execute },
      clock: { now: () => new Date() },
    }).forTenant("default");
    await expect(client.maintenance.purgeExpiredIdempotencyKeys(null!)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_input" },
    });
    for (const before of ["bad", null, 12, new Date("bad")]) {
      await expect(
        client.maintenance.purgeExpiredIdempotencyKeys({
          before: before as InstantInput,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { path: ["before"] } });
    }
    await expect(
      client.maintenance.purgeExpiredIdempotencyKeys(
        {},
        {
          transaction: {} as never,
        },
      ),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "transaction_unsupported" },
    });
    const invalidClock = createBooking({
      adapter: { ...fakeAdapter, execute },
      clock: { now: () => new Date("bad") },
    }).forTenant("default");
    await expect(invalidClock.maintenance.purgeExpiredIdempotencyKeys()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_clock" },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed command results and preserves branded adapter errors", async () => {
    const execute = vi.fn(fakeAdapter.execute.bind(fakeAdapter));
    const client = createBooking({
      adapter: { ...fakeAdapter, execute },
      clock: { now: () => new Date() },
    }).forTenant("default");
    for (const result of [
      { ok: false, reason: "not_found" } as const,
      { ok: true, replayed: true, bookingId: null, affected: 0 } as const,
      { ok: true, replayed: false, bookingId: "unexpected", affected: 0 } as const,
      { ok: true, replayed: false, bookingId: null, affected: -1 } as const,
      { ok: true, replayed: false, bookingId: null, affected: 1.5 } as const,
    ]) {
      execute.mockResolvedValueOnce(result);
      await expect(client.maintenance.purgeExpiredIdempotencyKeys()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "command_result_invalid" },
      });
    }
    const failure = new BookingError("SCHEMA_OUTDATED", "Schema outdated");
    execute.mockRejectedValueOnce(failure);
    await expect(client.maintenance.purgeExpiredIdempotencyKeys()).rejects.toBe(failure);
  });
});
