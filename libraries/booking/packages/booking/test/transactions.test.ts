import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BookingAdapter } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import type { BookingClient } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const now = "2026-11-17T00:00:00.000Z";
const startsAt = "2026-11-20T09:00:00.000Z";
const candidate = { bookingTypeId: "type", startsAt };
const resourceInput = { id: "resource", kind: "person", name: "Host" };

function setup(adapter = memoryAdapter()) {
  let sequence = 0;
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(now) },
    generateId: (prefix) => `${prefix}_${++sequence}`,
  }).forTenant("tenant-a");

  return { adapter, client };
}

async function configure(client: BookingClient<MemoryTransaction>) {
  await client.resources.create(resourceInput);
  await client.schedules.create({
    resourceId: "resource",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [{ weekday: 5, start: "09:00", end: "12:00" }],
  });
  await client.bookingTypes.create({
    id: "type",
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: "resource" }],
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe("US020 transaction composition (ADR-0020, DEC025, R3/R5)", () => {
  it("binds every read and command, returns callback output and preserves tenant scope", async () => {
    const { adapter, client } = setup();
    const owner = vi.spyOn(adapter, "transaction");
    const execute = vi.spyOn(adapter, "execute");
    const reads = [
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.resources, "list"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.schedules, "list"),
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.bookingTypes, "list"),
      vi.spyOn(adapter.read.bookings, "get"),
      vi.spyOn(adapter.read.bookings, "list"),
      vi.spyOn(adapter.read.bookings, "findBlocking"),
      vi.spyOn(adapter.read.events, "list"),
      vi.spyOn(adapter.read.idempotency, "find"),
    ];
    const output = { completed: true };

    await expect(
      client.transaction(async (scoped) => {
        await configure(scoped);
        await scoped.resources.list({});
        await scoped.schedules.list({});
        await scoped.bookingTypes.list({});
        await scoped.availability.list({
          bookingTypeId: "type",
          range: { from: startsAt, to: "2026-11-20T12:00:00.000Z" },
        });
        const booking = await scoped.bookings.create({
          ...candidate,
          idempotencyKey: "create-key",
        });
        await scoped.bookings.list({});
        await scoped.bookings.history({ id: booking.id });
        await scoped.maintenance.purgeExpiredIdempotencyKeys({});
        await scoped.transaction(async (nested) => {
          expect(await nested.resources.get({ id: "resource" })).toMatchObject(resourceInput);
        });
        await scoped.forTenant("tenant-b").resources.create(resourceInput);
        expect(await scoped.forTenant("tenant-b").resources.list({})).toMatchObject({
          items: [expect.objectContaining({ tenantId: "tenant-b" })],
        });
        expect(await client.resources.list({})).toMatchObject({ items: [] });
        return output;
      }),
    ).resolves.toBe(output);

    expect(owner).toHaveBeenCalledTimes(1);
    const handle = execute.mock.calls[0]?.[1]?.transaction;
    expect(handle).toBeDefined();
    for (const spy of [...reads, execute]) {
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        // The one outside read intentionally observes committed state only.
        if (spy === reads[1] && call[1] === undefined) continue;
        expect(call[1]?.transaction).toBe(handle);
      }
    }
    expect(await client.resources.list({})).toMatchObject({ items: [resourceInput] });
    expect(await client.forTenant("tenant-b").resources.list({})).toMatchObject({
      items: [resourceInput],
    });
  });

  it("joins caller scope without opening another transaction and accepts the same explicit handle", async () => {
    const { adapter } = setup();
    const { client } = setup(adapter);
    const owner = vi.spyOn(adapter, "transaction");

    await adapter.transaction!(async (transaction) => {
      await client.transaction(
        async (scoped) => {
          await scoped.resources.create(resourceInput, { transaction });
          await scoped.transaction(
            async (nested) => {
              await nested.resources.update({ id: "resource", name: "Updated" });
            },
            { transaction },
          );
          expect(await client.resources.get({ id: "resource" }, { transaction })).toMatchObject({
            name: "Updated",
          });
        },
        { transaction },
      );
    });
    expect(owner).toHaveBeenCalledTimes(1);
    expect(await client.resources.get({ id: "resource" })).toMatchObject({ name: "Updated" });
  });

  it("rejects conflicting explicit handles for reads, commands and nested composition", async () => {
    const { client } = setup();
    await memoryAdapter().transaction!(async (foreign) => {
      await client.transaction(async (scoped) => {
        const options = { transaction: foreign };
        const expected = { code: "VALIDATION_FAILED", details: { reason: "transaction_mismatch" } };
        await expect(scoped.resources.list({}, options)).rejects.toMatchObject(expected);
        await expect(scoped.resources.create(resourceInput, options)).rejects.toMatchObject(
          expected,
        );
        await expect(scoped.transaction(async () => undefined, options)).rejects.toMatchObject(
          expected,
        );
        await scoped.resources.create(resourceInput);
      });
    });
  });

  it("propagates callback errors unchanged and rolls back aggregates, events and claims", async () => {
    const { adapter, client } = setup();
    const failure = new Error("application failure");
    let bookingId = "";
    await expect(
      client.transaction(async (scoped) => {
        await configure(scoped);
        bookingId = (await scoped.bookings.create({ ...candidate, idempotencyKey: "rollback" })).id;
        await scoped.forTenant("tenant-b").resources.create(resourceInput);
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(await client.resources.list({})).toMatchObject({ items: [] });
    expect(await client.schedules.list({})).toMatchObject({ items: [] });
    expect(await client.bookingTypes.list({})).toMatchObject({ items: [] });
    expect(await client.bookings.list({})).toMatchObject({ items: [] });
    expect(await client.forTenant("tenant-b").resources.list({})).toMatchObject({ items: [] });
    expect(await adapter.read.events.list({ tenantId: "tenant-a", bookingId })).toEqual({
      events: [],
    });
    expect(
      await adapter.read.idempotency.find({
        tenantId: "tenant-a",
        scope: "bookings.create",
        key: "rollback",
      }),
    ).toBeNull();
  });

  it("keeps earlier writes and remains usable after a caught command conflict (R3)", async () => {
    const { adapter, client } = setup();
    const execute = vi.spyOn(adapter, "execute");
    await client.transaction(async (scoped) => {
      await configure(scoped);
      const first = await scoped.bookings.create(candidate);
      // Simulate a stale availability read so the adapter, rather than core, rejects the command.
      vi.spyOn(adapter.read.bookings, "findBlocking").mockResolvedValueOnce({ blocked: [] });
      await expect(
        scoped.bookings.create({ ...candidate, idempotencyKey: "conflict" }),
      ).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
      expect(
        execute.mock.calls.filter(([command]) => command.type === "booking.create"),
      ).toHaveLength(2);
      const second = await scoped.bookings.create({
        ...candidate,
        startsAt: "2026-11-20T10:00:00.000Z",
      });
      expect(await scoped.bookings.history({ id: first.id })).toMatchObject({
        events: [{ type: "created" }],
      });
      expect(await scoped.bookings.history({ id: second.id })).toMatchObject({
        events: [{ type: "created" }],
      });
    });
    expect((await client.bookings.list({})).items).toHaveLength(2);
    expect(
      await adapter.read.idempotency.find({
        tenantId: "tenant-a",
        scope: "bookings.create",
        key: "conflict",
      }),
    ).toBeNull();
  });

  it("rejects closed and foreign handles and escaped callback clients through the adapter", async () => {
    const { adapter, client } = setup();
    let escaped: BookingClient<MemoryTransaction> | undefined;
    let closed: MemoryTransaction | undefined;
    await adapter.transaction!(async (transaction) => {
      closed = transaction;
      await client.transaction(
        async (scoped) => {
          escaped = scoped;
        },
        { transaction },
      );
    });
    const expected = { code: "VALIDATION_FAILED", details: { reason: "invalid_transaction" } };
    await expect(escaped!.resources.list({})).rejects.toMatchObject(expected);
    await expect(escaped!.resources.create(resourceInput)).rejects.toMatchObject(expected);
    await expect(client.resources.list({}, { transaction: closed! })).rejects.toMatchObject(
      expected,
    );
    await expect(
      client.transaction(async (scoped) => scoped.resources.list({}), {
        transaction: closed!,
      }),
    ).rejects.toMatchObject(expected);
    await memoryAdapter().transaction!(async (foreign) => {
      await expect(
        client.resources.create(resourceInput, { transaction: foreign }),
      ).rejects.toMatchObject(expected);
      await expect(client.resources.list({}, { transaction: foreign })).rejects.toMatchObject(
        expected,
      );
    });
  });

  it("rejects transaction input on non-joining adapters and composition without an owner", async () => {
    const client = createBooking({ adapter: fakeAdapter }).forTenant("default");
    const options = { transaction: {} } as unknown as { transaction: never };
    const expected = { code: "VALIDATION_FAILED", details: { reason: "transaction_unsupported" } };
    await expect(client.resources.list({}, options)).rejects.toMatchObject(expected);
    await expect(client.resources.create(resourceInput, options)).rejects.toMatchObject(expected);
    await expect(client.transaction(async () => undefined, options)).rejects.toMatchObject(
      expected,
    );
    await expect(client.transaction(async () => undefined)).rejects.toMatchObject(expected);
  });

  it("lets the adapter rerun the callback without multiplying retries or nested owners", async () => {
    const memory = memoryAdapter();
    const retry = new Error("simulate serialization rollback");
    let ownerCalls = 0;
    const handles: MemoryTransaction[] = [];
    const adapter: BookingAdapter<MemoryTransaction> = {
      ...memory,
      async transaction(fn) {
        ownerCalls += 1;
        try {
          await memory.transaction!(async (transaction) => {
            handles.push(transaction);
            await fn(transaction);
            throw retry;
          });
        } catch (error) {
          if (error !== retry) throw error;
        }
        return memory.transaction!(async (transaction) => {
          handles.push(transaction);
          return fn(transaction);
        });
      },
    };
    const { client } = setup(adapter);
    const callback = vi.fn(async (scoped: BookingClient<MemoryTransaction>) => {
      await scoped.transaction(async (nested) => {
        await nested.resources.create(resourceInput);
      });
      return scoped.resources.get({ id: "resource" });
    });
    await expect(client.transaction(callback)).resolves.toMatchObject(resourceInput);
    expect(ownerCalls).toBe(1);
    expect(callback).toHaveBeenCalledTimes(2);
    expect(handles[0]).not.toBe(handles[1]);
    expect((await client.resources.list({})).items).toHaveLength(1);
  });

  it("does not retry an adapter exhaustion error", async () => {
    const { adapter, client } = setup();
    const failure = { code: "CONCURRENCY_RETRY_EXHAUSTED" };
    const owner = vi.spyOn(adapter, "transaction").mockRejectedValue(failure);
    const callback = vi.fn();
    await expect(client.transaction(callback)).rejects.toBe(failure);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(callback).not.toHaveBeenCalled();
  });
});
