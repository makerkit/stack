import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { Resource, Schedule } from "@makerkit/booking-core";
import { createBooking } from "../src/create-booking.ts";
import { isBookingError } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { CreateBookingTypeInput } from "../src/namespaces/booking-types.ts";
import { fakeAdapter } from "./helpers/fake-adapter.ts";

const now = "2026-11-16T12:00:00.000Z";
const timestamps = { createdAt: now, updatedAt: now };

function resource(id = "r", tenantId = "default"): Omit<Resource, "version"> {
  return {
    id,
    tenantId,
    name: "Host",
    kind: "person",
    defaultScheduleId: null,
    metadata: {},
    archivedAt: null,
    ...timestamps,
  };
}

function schedule(resourceId: string | null = null): Omit<Schedule, "version"> {
  return {
    id: "s",
    tenantId: "default",
    resourceId,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [],
    ...timestamps,
  };
}

function input(overrides: Record<string, unknown> = {}): CreateBookingTypeInput {
  return {
    name: "Consultation",
    durationMinutes: 30,
    assignments: [{ resourceId: "r" }],
    ...overrides,
  } as CreateBookingTypeInput;
}

/** A resource whose default schedule lets booking types reference it. */
async function seedScheduledResource(
  adapter: ReturnType<typeof memoryAdapter>,
  tenantId = "default",
): Promise<void> {
  await adapter.execute({
    type: "schedule.upsert",
    tenantId,
    schedule: { ...schedule(), id: "hours", tenantId },
  });
  await adapter.execute({
    type: "resource.upsert",
    tenantId,
    resource: { ...resource("r", tenantId), defaultScheduleId: "hours" },
  });
}

async function setup() {
  const adapter = memoryAdapter();
  await seedScheduledResource(adapter);
  const clock = vi.fn(() => new Date(now));
  const generateId = vi.fn((prefix: string) => `${prefix}_generated`);
  const client = createBooking({ adapter, clock: { now: clock }, generateId }).forTenant("default");
  return { adapter, client, clock, generateId };
}

const invalid = (reason: string, path?: (string | number)[]) =>
  expect.objectContaining({
    code: "VALIDATION_FAILED",
    details: expect.objectContaining({
      reason,
      value: expect.any(String),
      ...(path === undefined ? {} : { path }),
    }),
  });

afterEach(() => vi.restoreAllMocks());

describe("US009 booking-type create/get/list (ADR-0013/0017)", () => {
  it("persists documented defaults, a btyp ID and one operation timestamp", async () => {
    const { client, adapter, clock, generateId } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    const created = await client.bookingTypes.create(input());
    expect(created).toEqual({
      id: "btyp_generated",
      tenantId: "default",
      name: "Consultation",
      slug: null,
      durationMinutes: 30,
      slotIntervalMinutes: 30,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
      minNoticeMinutes: 0,
      bookingWindow: { kind: "rolling", days: 365 },
      assignments: [{ resourceId: "r", scheduleId: null }],
      metadata: {},
      archivedAt: null,
      version: 1,
      ...timestamps,
    });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ type: "bookingType.upsert", expectedVersion: 0 }),
      undefined,
    );
    expect(generateId).toHaveBeenCalledExactlyOnceWith("btyp");
    expect(clock).toHaveBeenCalledTimes(1);
    expect(await client.bookingTypes.get({ id: created.id })).toEqual(created);
    expect(await client.bookingTypes.list({})).toEqual({ items: [created], nextCursor: null });
  });

  it.each([null, "r"])("accepts a shared or same-resource schedule (%s)", async (owner) => {
    const { adapter, client, generateId } = await setup();
    await adapter.execute({
      type: "schedule.upsert",
      tenantId: "default",
      schedule: schedule(owner),
    });
    const fields = input({
      id: "custom",
      slug: "consultation",
      slotIntervalMinutes: 15,
      bufferBeforeMinutes: 5,
      bufferAfterMinutes: 10,
      minNoticeMinutes: 60,
      bookingWindow: { kind: "rolling", days: 0 },
      assignments: [{ resourceId: "r", scheduleId: "s" }],
      metadata: { nested: { value: 1 } },
    });
    const created = await client.bookingTypes.create(fields);
    expect(created).toMatchObject(fields);
    expect(created.version).toBe(1);
    expect(generateId).not.toHaveBeenCalled();
  });

  it("validates the inherited default schedule and preserves null on the assignment", async () => {
    const { adapter, client } = await setup();
    await adapter.execute({ type: "schedule.upsert", tenantId: "default", schedule: schedule() });
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "default",
      resource: { ...resource(), defaultScheduleId: "s" },
    });
    expect((await client.bookingTypes.create(input())).assignments).toEqual([
      { resourceId: "r", scheduleId: null },
    ]);
  });

  it.each([true, false])(
    "rejects another resource's schedule, explicit=%s (edge 9)",
    async (explicit) => {
      const { adapter, client } = await setup();
      await adapter.execute({
        type: "resource.upsert",
        tenantId: "default",
        resource: resource("other"),
      });
      await adapter.execute({
        type: "schedule.upsert",
        tenantId: "default",
        schedule: schedule("other"),
      });
      if (!explicit) {
        // Seed an invalid default through the read seam to exercise service ownership checks.
        vi.spyOn(adapter.read.resources, "get").mockResolvedValue({
          ...resource(),
          defaultScheduleId: "s",
          version: 1,
        });
      }
      const execute = vi.spyOn(adapter, "execute");
      const assignments = [{ resourceId: "r", ...(explicit ? { scheduleId: "s" } : {}) }];
      await expect(client.bookingTypes.create(input({ assignments }))).rejects.toEqual(
        invalid("schedule_resource_mismatch", ["assignments", 0, "scheduleId"]),
      );
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it("requires tenant-local references and rejects archived resources", async () => {
    const { adapter, client } = await setup();
    await expect(
      client.bookingTypes.create(input({ assignments: [{ resourceId: "absent" }] })),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      client.bookingTypes.create(input({ assignments: [{ resourceId: "r", scheduleId: "s" }] })),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await adapter.execute({ type: "schedule.upsert", tenantId: "default", schedule: schedule() });
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "other",
      resource: resource("r", "other"),
    });
    await expect(
      client
        .forTenant("other")
        .bookingTypes.create(input({ assignments: [{ resourceId: "r", scheduleId: "s" }] })),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "default",
      resource: { ...resource(), archivedAt: now },
    });
    await expect(client.bookingTypes.create(input())).rejects.toEqual(
      invalid("entity_archived", ["assignments", 0, "resourceId"]),
    );
  });

  it("accepted a resource without a schedule and failed later at availability: now schedule_required at creation", async () => {
    const { adapter, client } = await setup();
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "default",
      resource: resource("unscheduled"),
    });
    const execute = vi.spyOn(adapter, "execute");
    const error: unknown = await client.bookingTypes
      .create(input({ assignments: [{ resourceId: "r" }, { resourceId: "unscheduled" }] }))
      .catch((failure: unknown) => failure);
    expect(error).toEqual(invalid("schedule_required", ["assignments", 1, "scheduleId"]));
    expect(isBookingError(error, "VALIDATION_FAILED") && error.details.reason).toBe(
      "schedule_required",
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it("creates atomically once for a duplicate ID (DEC004, edge 7)", async () => {
    const { client } = await setup();
    const results = await Promise.allSettled([
      client.bookingTypes.create(input({ id: "same", name: "First" })),
      client.bookingTypes.create(input({ id: "same", name: "Second" })),
    ]);
    const successes = results.filter((result) => result.status === "fulfilled");
    const failures = results.filter((result) => result.status === "rejected");
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0]!.reason).toEqual(invalid("entity_exists", ["id"]));
    expect(await client.bookingTypes.get({ id: "same" })).toEqual(successes[0]!.value);
    expect((await client.bookingTypes.get({ id: "same" })).version).toBe(1);
  });

  it("ignores caller tenant fields, isolates identical IDs and paginates", async () => {
    const { adapter, client } = await setup();
    await seedScheduledResource(adapter, "other");
    const other = client.forTenant("other");
    await other.bookingTypes.create(input({ id: "a", name: "Other" }));
    for (const id of ["a", "b", "c"]) {
      await client.bookingTypes.create(input({ id, tenantId: "other" }));
    }
    const first = await client.bookingTypes.list({ limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(first.nextCursor).toEqual(expect.any(String));
    const second = await client.bookingTypes.list({ limit: 2, cursor: first.nextCursor! });
    expect(second.items.map((item) => item.id)).toEqual(["c"]);
    expect(second.nextCursor).toBeNull();
    expect((await other.bookingTypes.list({})).items.map((item) => item.name)).toEqual(["Other"]);
    await expect(other.bookingTypes.get({ id: "b" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.bookingTypes.list({ cursor: "invalid" })).rejects.toEqual(
      invalid("invalid_cursor"),
    );
    const list = vi.spyOn(adapter.read.bookingTypes, "list");
    await client.bookingTypes.list({});
    expect(list).toHaveBeenCalledWith({ tenantId: "default", limit: 50 }, undefined);
  });

  it("forwards transaction options to every read/command and rolls back", async () => {
    const { adapter, client } = await setup();
    const referenceRead = vi.spyOn(adapter.read.resources, "get");
    const scheduleRead = vi.spyOn(adapter.read.schedules, "get");
    const get = vi.spyOn(adapter.read.bookingTypes, "get");
    const list = vi.spyOn(adapter.read.bookingTypes, "list");
    const execute = vi.spyOn(adapter, "execute");
    await expect(
      adapter.transaction!(async (transaction) => {
        const options = { transaction };
        await adapter.execute(
          { type: "schedule.upsert", tenantId: "default", schedule: schedule() },
          options,
        );
        await client.bookingTypes.create(
          input({ id: "joined", assignments: [{ resourceId: "r", scheduleId: "s" }] }),
          options,
        );
        await client.bookingTypes.get({ id: "joined" }, options);
        expect((await client.bookingTypes.list({}, options)).items).toHaveLength(1);
        for (const spy of [referenceRead, scheduleRead, get, list, execute]) {
          expect(spy.mock.lastCall?.[1]).toEqual({ transaction: options.transaction });
        }
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await expect(client.bookingTypes.get({ id: "joined" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it.each([
    ["name", ""],
    ["id", ""],
    ["slug", null],
    ["slug", ""],
    ["durationMinutes", 0],
    ["durationMinutes", 1.5],
    ["durationMinutes", Number.MAX_SAFE_INTEGER + 1],
    ["slotIntervalMinutes", null],
    ["slotIntervalMinutes", -1],
    ["bufferBeforeMinutes", -1],
    ["bufferAfterMinutes", NaN],
    ["minNoticeMinutes", Infinity],
    ["bookingWindow", null],
    ["bookingWindow", { kind: "fixed", days: 1 }],
    ["bookingWindow", { kind: "rolling", days: -1 }],
    ["bookingWindow", { kind: "rolling", days: Number.MAX_SAFE_INTEGER }],
    ["assignments", []],
    ["assignments", [{ resourceId: "r" }, { resourceId: "r" }]],
    ["assignments", null],
    ["assignments", [null]],
    ["assignments", [{}]],
    ["assignments", [{ resourceId: "r", scheduleId: null }]],
    ["metadata", { invalid: undefined }],
  ])("rejects invalid %s=%j without commands", async (field, value) => {
    const { adapter, client } = await setup();
    const execute = vi.spyOn(adapter, "execute");
    await expect(client.bookingTypes.create(input({ [field]: value }))).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed wrappers, lookup IDs and pagination before reads", async () => {
    const { adapter, client } = await setup();
    await expect(
      client.bookingTypes.create(null as unknown as CreateBookingTypeInput),
    ).rejects.toEqual(invalid("invalid_input"));
    const get = vi.spyOn(adapter.read.bookingTypes, "get");
    await expect(client.bookingTypes.get({ id: "" })).rejects.toEqual(
      invalid("invalid_field", ["id"]),
    );
    expect(get).not.toHaveBeenCalled();
    await expect(client.bookingTypes.list({ limit: 101 })).rejects.toEqual(
      invalid("invalid_limit", ["limit"]),
    );
  });

  it("maps a conflict to schedule_required only when an assignment relies on a default", async () => {
    const { adapter, client } = await setup();
    const execute = vi
      .spyOn(adapter, "execute")
      .mockResolvedValue({ ok: false, reason: "conflict" });
    await expect(client.bookingTypes.create(input())).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "schedule_required", path: ["assignments", 0, "scheduleId"] },
    });

    // With every assignment on its own schedule, no write of this type can conflict.
    execute.mockRestore();
    await adapter.execute({ type: "schedule.upsert", tenantId: "default", schedule: schedule() });
    vi.spyOn(adapter, "execute").mockResolvedValue({ ok: false, reason: "conflict" });
    await expect(
      client.bookingTypes.create(input({ assignments: [{ resourceId: "r", scheduleId: "s" }] })),
    ).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "command_result_invalid" },
    });
  });

  it.each(["not_found", "idempotency_mismatch", "future_reason"] as const)(
    "handles adapter creation failure %s without inferring success",
    async (reason) => {
      const { adapter, client } = await setup();
      const result = { ok: false, reason };
      // The command failure union is growable; exercise a future adapter reason as JS input.
      vi.spyOn(adapter, "execute").mockResolvedValue(
        result as Awaited<ReturnType<typeof adapter.execute>>,
      );
      await expect(client.bookingTypes.create(input())).rejects.toMatchObject({
        code: reason === "not_found" ? "NOT_FOUND" : "ADAPTER_ERROR",
      });
    },
  );

  it("uses one clock snapshot for each read operation", async () => {
    const { client, clock } = await setup();
    await client.bookingTypes.create(input());
    clock.mockClear();
    await client.bookingTypes.get({ id: "btyp_generated" });
    expect(clock).toHaveBeenCalledTimes(1);
    await client.bookingTypes.list({});
    expect(clock).toHaveBeenCalledTimes(2);
  });

  it("rejects unsupported transactions and malformed options before adapter calls", async () => {
    const { client } = await setup();
    const unsupported = createBooking({
      adapter: fakeAdapter,
      clock: { now: () => new Date(now) },
    }).forTenant("default");
    // JavaScript callers can supply a handle despite the never transaction type.
    const options = { transaction: {} } as never;
    for (const call of [
      () => unsupported.bookingTypes.create(input(), options),
      () => unsupported.bookingTypes.get({ id: "b" }, options),
      () => unsupported.bookingTypes.list({}, options),
    ]) {
      await expect(call()).rejects.toEqual(invalid("transaction_unsupported"));
    }
    await expect(client.bookingTypes.create(input(), null as never)).rejects.toEqual(
      invalid("invalid_input", ["options"]),
    );
    await client.bookingTypes.create(input(), {});
  });

  it.each([
    null,
    {},
    { ok: "yes" },
    { ok: true },
    { ok: true, replayed: true, bookingId: null, affected: 1 },
    { ok: true, replayed: false, bookingId: "unexpected", affected: 1 },
    { ok: true, replayed: false, bookingId: null, affected: 0 },
  ])("rejects malformed adapter outcomes %j", async (result) => {
    const { adapter, client } = await setup();
    vi.spyOn(adapter, "execute").mockResolvedValue(
      result as Awaited<ReturnType<typeof adapter.execute>>,
    );
    await expect(client.bookingTypes.create(input())).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
  });

  it("rejects a missing persisted aggregate after reported success", async () => {
    const { adapter, client } = await setup();
    vi.spyOn(adapter.read.bookingTypes, "get").mockResolvedValue(null);
    await expect(client.bookingTypes.create(input())).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
    });
  });
});
