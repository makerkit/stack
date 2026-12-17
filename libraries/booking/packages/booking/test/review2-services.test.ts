import type { CreateBookingTypeInput } from "../src/namespaces/booking-types.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import { describe, expect, it, vi } from "vite-plus/test";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { JsonObject } from "@makerkit/booking-core";
import type { BookingAdapter, CommandResult } from "../src/adapter.ts";
import { createBooking } from "../src/create-booking.ts";
import { validateBookingMetadata } from "../src/internal/metadata.ts";
import { memoryAdapter } from "../src/memory.ts";

const scheduleInput = { name: "Week", timeZone: "UTC", rules: [] };
const typeInput: CreateBookingTypeInput = {
  name: "Meeting",
  durationMinutes: 30,
  assignments: [{ resourceId: "r" }],
};
const invalid = (reason: string, path: (string | number)[]) => ({
  code: "VALIDATION_FAILED",
  details: { reason, path },
});

async function fixture() {
  const adapter = memoryAdapter();
  let time = Date.parse("2031-01-01T00:00:00.000Z");
  const config = { adapter, clock: { now: () => new Date(time) } };
  const client = createBooking(config).forTenant("default");
  await client.resources.create({ id: "r", kind: "room", name: "Room" });
  await client.schedules.create({
    resourceId: "r",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
  });
  return {
    adapter,
    client,
    config,
    advance: () => {
      time += 60_000;
    },
  };
}

describe("review 2 service regressions", () => {
  it("SV1 stamps resource defaults with the operation instant", async () => {
    const { client, advance } = await fixture();
    advance();
    await client.schedules.create({ ...scheduleInput, resourceId: "r", isDefault: true });
    expect((await client.resources.get({ id: "r" })).updatedAt).toBe("2031-01-01T00:01:00.000Z");
  });

  it.each([
    "durationMinutes",
    "slotIntervalMinutes",
    "bufferBeforeMinutes",
    "bufferAfterMinutes",
    "minNoticeMinutes",
  ])("SV2 rejects int4 overflow in %s on create and update", async (field) => {
    const { client } = await fixture();
    await expect(
      client.bookingTypes.create({ ...typeInput, [field]: 2147483648 }),
    ).rejects.toMatchObject(invalid("out_of_range", [field]));
    await client.bookingTypes.create({ ...typeInput, id: "bt" });
    await expect(
      client.bookingTypes.update({ id: "bt", [field]: 2147483648 }),
    ).rejects.toMatchObject(invalid("out_of_range", [field]));
  });

  it("SV3 maps slug_taken on creation and update", async () => {
    const { adapter, config } = await fixture();
    const client = createBooking({
      ...config,
      adapter: { ...adapter, execute: async () => ({ ok: false, reason: "slug_taken" }) },
    }).forTenant("default");
    await expect(client.bookingTypes.create({ ...typeInput, slug: "taken" })).rejects.toMatchObject(
      invalid("slug_taken", ["slug"]),
    );
    const original = createBooking(config).forTenant("default");
    await original.bookingTypes.create({ ...typeInput, id: "bt" });
    await expect(client.bookingTypes.update({ id: "bt", slug: "taken" })).rejects.toMatchObject(
      invalid("slug_taken", ["slug"]),
    );
  });

  it("SV3 reports memory slug collisions on create and update", async () => {
    const { client } = await fixture();
    await client.bookingTypes.create({ ...typeInput, id: "one", slug: "taken" });
    await client.bookingTypes.create({ ...typeInput, id: "two", slug: "other" });

    await expect(client.bookingTypes.create({ ...typeInput, slug: "taken" })).rejects.toMatchObject(
      invalid("slug_taken", ["slug"]),
    );
    await expect(client.bookingTypes.update({ id: "two", slug: "taken" })).rejects.toMatchObject(
      invalid("slug_taken", ["slug"]),
    );
  });

  it.each([
    null,
    42,
    { issues: "bad" },
    { issues: [null] },
    { issues: [{ message: "secret", path: [null] }] },
    { issues: [{ message: "secret", path: "bad" }] },
    {
      get issues() {
        throw new Error("secret");
      },
    },
    {
      get value() {
        throw new Error("secret");
      },
    },
  ])("SV4 sanitizes malformed schema result %#", async (result) => {
    const schema = {
      "~standard": { version: 1, vendor: "test", validate: () => result },
    } as unknown as StandardSchemaV1<JsonObject, JsonObject>;
    await expect(validateBookingMetadata({}, schema)).rejects.toMatchObject(
      invalid("metadata_validation_failed", ["metadata"]),
    );
  });

  it("SV5 rejects accessors without invoking them and sanitizes hostile reflection", async () => {
    const { client } = await fixture();
    let reads = 0;
    await expect(
      client.resources.create({
        name: "Room",
        get kind() {
          reads++;
          return reads === 1 ? "room" : "";
        },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { reason: "invalid_input" } });
    expect(reads).toBe(0);
    const hostile = new Proxy(
      { kind: "room", name: "Room" },
      {
        getPrototypeOf() {
          throw new Error("secret");
        },
      },
    );
    await expect(client.resources.create(hostile)).rejects.toMatchObject(
      invalid("invalid_input", []),
    );
  });

  it("SV5 snapshots nested data and rejects hostile arrays and property reflection", async () => {
    const { client } = await fixture();
    const assignment = {
      get resourceId(): string {
        throw new Error("secret");
      },
    };
    await expect(
      client.bookingTypes.create({ ...typeInput, assignments: [assignment] }),
    ).rejects.toMatchObject(invalid("invalid_input", ["assignments", 0]));

    const rules = new Proxy([], {
      getOwnPropertyDescriptor() {
        throw new Error("secret");
      },
    });
    await expect(client.schedules.create({ ...scheduleInput, rules })).rejects.toMatchObject(
      invalid("invalid_input", ["rules"]),
    );

    const revoked = Proxy.revocable({ id: "r" }, {});
    revoked.revoke();
    await expect(client.resources.get(revoked.proxy)).rejects.toMatchObject(
      invalid("invalid_input", []),
    );

    const input = new Proxy(
      { id: "r" },
      {
        ownKeys() {
          throw new Error("secret");
        },
      },
    );
    await expect(client.resources.get(input)).rejects.toMatchObject(invalid("invalid_input", []));
  });

  it("SV5 keeps validated fields stable while awaiting references", async () => {
    const { client, adapter, config } = await fixture();
    const input = { ...typeInput, id: "stable" };
    const wrapped = createBooking({
      ...config,
      adapter: {
        ...adapter,
        read: {
          ...adapter.read,
          resources: {
            ...adapter.read.resources,
            get: async (query, options) => {
              input.id = "changed";
              return adapter.read.resources.get(query, options);
            },
          },
        },
      },
    }).forTenant("default");
    expect((await wrapped.bookingTypes.create(input)).id).toBe("stable");
    await expect(client.bookingTypes.get({ id: "stable" })).resolves.toMatchObject({
      id: "stable",
    });
  });

  it("SV6 bounds ids, tenantId, generated ids and slugs by UTF-8 bytes", async () => {
    const { client, config } = await fixture();
    const long = "😀".repeat(64);
    await expect(
      client.resources.create({ id: long, name: "Room", kind: "room" }),
    ).rejects.toMatchObject(invalid("out_of_range", ["id"]));
    expect(() => client.forTenant(long)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: expect.objectContaining({ reason: "out_of_range", path: ["tenantId"] }),
      }),
    );
    await expect(client.bookingTypes.create({ ...typeInput, slug: long })).rejects.toMatchObject(
      invalid("out_of_range", ["slug"]),
    );
    await expect(
      createBooking({ ...config, generateId: () => long })
        .forTenant("default")
        .schedules.create(scheduleInput),
    ).rejects.toMatchObject(invalid("out_of_range", ["id"]));
    await expect(client.resources.get({ id: long })).rejects.toMatchObject(
      invalid("out_of_range", ["id"]),
    );
    await expect(
      client.resources.create({ id: "é".repeat(127) + "a", name: "Room", kind: "room" }),
    ).resolves.toBeDefined();
  });

  it("SV7 repeated archives preserve version and timestamps", async () => {
    const { client, advance } = await fixture();
    await client.bookingTypes.create({ ...typeInput, id: "bt" });
    const resource = await client.resources.archive({ id: "r" });
    const bookingType = await client.bookingTypes.archive({ id: "bt" });
    advance();
    expect(await client.resources.archive({ id: "r" })).toEqual(resource);
    expect(await client.bookingTypes.archive({ id: "bt" })).toEqual(bookingType);
  });

  it.each([
    null,
    undefined,
    { ok: true },
    { ok: false, reason: "unknown" },
    { ok: true, replayed: true, bookingId: null, affected: 1 },
    {
      get ok() {
        throw new Error("secret");
      },
    },
  ])("SV8 rejects malformed command results across all mutations %#", async (result) => {
    const { client, adapter, config } = await fixture();
    const schedule = await client.schedules.create(scheduleInput);
    await client.bookingTypes.create({ ...typeInput, id: "bt" });
    const wrapped: BookingAdapter<MemoryTransaction> = {
      ...adapter,
      execute: async () => result as CommandResult,
    };
    const c = createBooking({ ...config, adapter: wrapped }).forTenant("default");
    const calls = [
      () => c.resources.create({ name: "Room", kind: "room" }),
      () => c.resources.update({ id: "r", name: "New" }),
      () => c.resources.archive({ id: "r" }),
      () => c.schedules.create(scheduleInput),
      () => c.schedules.update({ id: schedule.id, name: "New" }),
      () => c.bookingTypes.create(typeInput),
      () => c.bookingTypes.update({ id: "bt", name: "New" }),
      () => c.bookingTypes.archive({ id: "bt" }),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "command_result_invalid" },
      });
    }
  });

  it("SV9 uses the same options paths for every implemented namespace", async () => {
    const { adapter, config } = await fixture();
    const noJoin = {
      ...adapter,
      capabilities: { joinTransaction: false },
    } as unknown as BookingAdapter<MemoryTransaction>;
    const c = createBooking({ ...config, adapter: noJoin }).forTenant("default");
    for (const namespace of [c.resources, c.schedules, c.bookingTypes]) {
      await expect(
        namespace.get({ id: "r" }, { transaction: {} as MemoryTransaction }),
      ).rejects.toMatchObject(invalid("transaction_unsupported", ["options", "transaction"]));
      await expect(
        namespace.list({}, [] as unknown as { transaction: MemoryTransaction }),
      ).rejects.toMatchObject(invalid("invalid_input", ["options"]));
    }
  });

  it("CC7 forwards only transaction to every adapter call", async () => {
    const { adapter, config } = await fixture();
    const seen: unknown[] = [];
    const c = createBooking({
      ...config,
      adapter: {
        ...adapter,
        read: {
          ...adapter.read,
          schedules: {
            ...adapter.read.schedules,
            list: async (input, options) => {
              seen.push(options);
              return adapter.read.schedules.list(input, options);
            },
          },
          bookingTypes: {
            ...adapter.read.bookingTypes,
            list: async (input, options) => {
              seen.push(options);
              return adapter.read.bookingTypes.list(input, options);
            },
          },
        },
      },
    }).forTenant("default");
    const options = { schema: "evil", jitter: () => 0 };
    await c.schedules.list({}, options as object);
    await c.bookingTypes.list({}, options as object);
    expect(seen).toEqual([undefined, undefined]);
  });
  it("CC7 strips extra options on every read and command while preserving the transaction handle", async () => {
    const { adapter, config } = await fixture();
    const spies = [
      vi.spyOn(adapter, "execute"),
      vi.spyOn(adapter.read.resources, "get"),
      vi.spyOn(adapter.read.resources, "list"),
      vi.spyOn(adapter.read.schedules, "get"),
      vi.spyOn(adapter.read.schedules, "list"),
      vi.spyOn(adapter.read.bookingTypes, "get"),
      vi.spyOn(adapter.read.bookingTypes, "list"),
    ];

    const c = createBooking(config).forTenant("default");
    await adapter.transaction!(async (transaction) => {
      const options = { transaction, schema: "evil", retries: 100 };
      await c.resources.create({ id: "new", name: "New", kind: "room" }, options);
      await c.resources.get({ id: "new" }, options);
      await c.resources.list({}, options);
      await c.resources.update({ id: "new", name: "Updated" }, options);
      const schedule = await c.schedules.create(
        { ...scheduleInput, resourceId: "new", isDefault: true },
        options,
      );
      await c.schedules.get({ id: schedule.id }, options);
      await c.schedules.list({}, options);
      await c.schedules.update({ id: schedule.id, name: "Updated" }, options);
      const bookingType = await c.bookingTypes.create(typeInput, options);
      await c.bookingTypes.get({ id: bookingType.id }, options);
      await c.bookingTypes.list({}, options);
      await c.bookingTypes.update({ id: bookingType.id, slug: "new" }, options);
      await c.bookingTypes.archive({ id: bookingType.id }, options);
      await c.resources.archive({ id: "new" }, options);

      const seen = spies.flatMap((spy) => spy.mock.calls.map((call) => call[1]));
      expect(seen.length).toBeGreaterThan(20);
      for (const forwarded of seen) {
        expect(Object.keys(forwarded as object)).toEqual(["transaction"]);
        expect((forwarded as { transaction: MemoryTransaction }).transaction).toBe(transaction);
      }
    });
  });
  it("SV9 validates options for pending namespace operations too", async () => {
    const { adapter, config } = await fixture();
    const noJoin = {
      ...adapter,
      capabilities: { joinTransaction: false },
    } as unknown as BookingAdapter<MemoryTransaction>;
    const c = createBooking({ ...config, adapter: noJoin }).forTenant("default");
    const options = { transaction: {} as MemoryTransaction };
    const calls = [
      () =>
        c.availability.list(
          {
            bookingTypeId: "bt",
            range: { from: "2031-01-01T00:00:00Z", to: "2031-01-02T00:00:00Z" },
          },
          options,
        ),
      () =>
        c.availability.check({ bookingTypeId: "bt", startsAt: "2031-01-01T00:00:00Z" }, options),
      () => c.bookings.create({ bookingTypeId: "bt", startsAt: "2031-01-01T00:00:00Z" }, options),
      () => c.bookings.get({ id: "bk" }, options),
      () => c.bookings.list({}, options),
      () => c.bookings.cancel({ id: "bk" }, options),
      () => c.bookings.reschedule({ id: "bk", startsAt: "2031-01-01T00:00:00Z" }, options),
      () => c.bookings.history({ id: "bk" }, options),
      () => c.maintenance.purgeExpiredIdempotencyKeys({}, options),
      () => c.schedules.delete({ id: "sch" }, options),
      () => c.schedules.setOverrides({ id: "sch", overrides: [] }, options),
      () => c.transaction(async () => undefined, options),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject(
        invalid("transaction_unsupported", ["options", "transaction"]),
      );
    }
  });
});
