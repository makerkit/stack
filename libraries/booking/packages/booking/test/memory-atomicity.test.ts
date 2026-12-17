import type { Allocation, Booking, BookingType, Resource, Schedule } from "@makerkit/booking-core";
import { BookingError } from "@makerkit/booking-core";
import type { BookingAdapter, BookingCommand } from "../src/adapter.ts";
import { memoryAdapter } from "../src/memory.ts";
import type { MemoryTransaction } from "../src/memory.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const now = "2026-02-01T00:00:00.000Z";
const at = "2026-02-10T09:00:00.000Z";
const end = "2026-02-10T09:30:00.000Z";
const timestamps = { createdAt: now, updatedAt: now };
type Adapter = BookingAdapter<MemoryTransaction>;

function resource(id = "r", tenantId = "a"): Omit<Resource, "version"> {
  return {
    id,
    tenantId,
    name: "Host",
    kind: "person",
    defaultScheduleId: null,
    metadata: { nested: { value: 1 } },
    archivedAt: null,
    ...timestamps,
  };
}

function schedule(id = "s", tenantId = "a"): Omit<Schedule, "version"> {
  return {
    id,
    tenantId,
    name: "Shared",
    resourceId: null,
    timeZone: "UTC",
    rules: [{ weekday: 1, start: "09:00", end: "24:00" }],
    overrides: [{ date: "2026-02-10", intervals: [] }],
    ...timestamps,
  };
}

function bookingType(id = "bt", tenantId = "a"): Omit<BookingType, "version"> {
  return {
    id,
    tenantId,
    name: "Visit",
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
    ...timestamps,
  };
}

function allocation(startsAt = at, endsAt = end, resourceId = "r"): Allocation {
  return { resourceId, startsAt, endsAt, blockedStartsAt: startsAt, blockedEndsAt: endsAt };
}

function create(
  id = "b",
  tenantId = "a",
  startsAt = at,
  endsAt = end,
): Extract<BookingCommand, { type: "booking.create" }> {
  const booking: Booking = {
    id,
    tenantId,
    bookingTypeId: "bt",
    status: "confirmed",
    startsAt,
    endsAt,
    allocations: [allocation(startsAt, endsAt)],
    attendees: [
      {
        name: "Guest",
        email: "guest@example.test",
        role: null,
        timeZone: "UTC",
        externalId: null,
        metadata: {},
      },
    ],
    metadata: { nested: { value: 1 } },
    version: 1,
    cancellation: null,
    ...timestamps,
  };
  return {
    type: "booking.create",
    tenantId,
    booking,
    event: {
      id: `created-${id}`,
      tenantId,
      bookingId: id,
      type: "created",
      at: now,
      payload: { v: 1 },
    },
    idempotency: null,
  };
}

function cancel(
  id = "b",
  expectedVersion = 1,
): Extract<BookingCommand, { type: "booking.setStatus" }> {
  return {
    type: "booking.setStatus",
    tenantId: "a",
    bookingId: id,
    expectedVersion,
    status: "cancelled",
    blocking: false,
    cancellation: { at: now, reason: "change" },
    event: {
      id: `cancel-${id}`,
      tenantId: "a",
      bookingId: id,
      type: "cancelled",
      at: now,
      payload: { v: 1 },
    },
    idempotency: null,
  };
}

function reschedule(
  id = "b",
  startsAt = "2026-02-10T09:15:00.000Z",
  endsAt = "2026-02-10T09:45:00.000Z",
): Extract<BookingCommand, { type: "booking.reschedule" }> {
  return {
    type: "booking.reschedule",
    tenantId: "a",
    bookingId: id,
    expectedVersion: 1,
    startsAt,
    endsAt,
    allocations: [allocation(startsAt, endsAt)],
    event: {
      id: `moved-${id}`,
      tenantId: "a",
      bookingId: id,
      type: "rescheduled",
      at: now,
      payload: { v: 1 },
    },
    idempotency: null,
  };
}

const claim = {
  scope: "create",
  key: "key",
  requestHash: "hash",
  expiresAt: "2026-02-02T00:00:00.000Z",
};
const ok = { ok: true, replayed: false, bookingId: null, affected: 1 };

/**
 * Writes resource "r" with default schedule "zz-hours". Adapters refuse an active booking type
 * whose assignment has no schedule when its resource has no default either.
 */
async function seedResource(adapter: Adapter, tenantId = "a"): Promise<void> {
  await adapter.execute({
    type: "schedule.upsert",
    tenantId,
    schedule: schedule("zz-hours", tenantId),
  });
  await adapter.execute({
    type: "resource.upsert",
    tenantId,
    resource: { ...resource("r", tenantId), defaultScheduleId: "zz-hours" },
  });
}

/** Writes seedResource's resource and type "bt", which relies on its default schedule. */
async function seed(adapter: Adapter, tenantId = "a"): Promise<void> {
  await seedResource(adapter, tenantId);
  await adapter.execute({
    type: "bookingType.upsert",
    tenantId,
    bookingType: bookingType("bt", tenantId),
  });
}

function createBarrier(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((release) => {
    resolve = release;
  });

  return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers({ now: Date.parse(now) }));
afterEach(() => vi.useRealTimers());

describe("memory configuration and tenant isolation (R5, ADR-0020)", () => {
  it("exports contract v1 with composition and a schema check", async () => {
    const adapter = memoryAdapter();
    expect(adapter).toMatchObject({
      id: "memory",
      contractVersion: 1,
      capabilities: { joinTransaction: true },
    });
    expect(await adapter.checkSchema()).toEqual({ version: 1 });
    expect(await adapter.read.resources.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(await adapter.read.schedules.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(await adapter.read.bookingTypes.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "missing" })).toBeNull();
  });

  it.each(["resource", "schedule", "bookingType"] as const)(
    "guards %s insert-only and updates, retaining creation time",
    async (kind) => {
      const adapter = memoryAdapter();
      const commands = {
        resource: {
          type: "resource.upsert",
          tenantId: "a",
          resource: resource(),
          expectedVersion: 0,
        },
        schedule: {
          type: "schedule.upsert",
          tenantId: "a",
          schedule: schedule(),
          expectedVersion: 0,
        },
        bookingType: {
          type: "bookingType.upsert",
          tenantId: "a",
          bookingType: bookingType(),
          expectedVersion: 0,
        },
      } satisfies Record<string, BookingCommand>;
      if (kind === "bookingType") await seedResource(adapter);
      const command = commands[kind];
      const results = await Promise.all([adapter.execute(command), adapter.execute(command)]);
      expect(results).toEqual([ok, { ok: false, reason: "version_mismatch" }]);
      expect(await adapter.execute({ ...command, expectedVersion: 2 })).toEqual({
        ok: false,
        reason: "version_mismatch",
      });
      const changed = structuredClone(command);
      let entity;
      if ("resource" in changed) {
        entity = changed.resource;
      } else if ("schedule" in changed) {
        entity = changed.schedule;
      } else {
        entity = changed.bookingType;
      }
      entity.createdAt = at;
      entity.updatedAt = at;
      expect(await adapter.execute({ ...changed, expectedVersion: 1 })).toEqual(ok);
      const reads = {
        resource: adapter.read.resources,
        schedule: adapter.read.schedules,
        bookingType: adapter.read.bookingTypes,
      };
      expect(await reads[kind].get({ tenantId: "a", id: entity.id })).toMatchObject({
        version: 2,
        createdAt: now,
        updatedAt: at,
      });
      expect(
        await adapter.execute({
          ...command,
          tenantId: "b",
          [kind]: {
            ...entity,
            tenantId: "b",
          },
          expectedVersion: 1,
        } as BookingCommand),
      ).toEqual({ ok: false, reason: "not_found" });
    },
  );

  it("sets defaults atomically and rejects tenant-local missing references", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    expect(
      await adapter.execute({
        type: "schedule.upsert",
        tenantId: "a",
        schedule: schedule(),
        defaultForResourceId: "missing",
        resourceUpdatedAt: now,
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(await adapter.read.schedules.get({ tenantId: "a", id: "s" })).toBeNull();
    expect(
      await adapter.execute({
        type: "schedule.upsert",
        tenantId: "a",
        schedule: schedule(),
        defaultForResourceId: "r",
        resourceUpdatedAt: now,
      }),
    ).toEqual(ok);
    expect(await adapter.read.resources.get({ tenantId: "a", id: "r" })).toMatchObject({
      defaultScheduleId: "s",
      version: 2,
      updatedAt: now,
    });
    expect(
      await adapter.execute({ type: "schedule.delete", tenantId: "a", scheduleId: "s" }),
    ).toEqual({ ok: false, reason: "conflict" });
    await expect(
      adapter.execute({
        type: "schedule.upsert",
        tenantId: "b",
        schedule: { ...schedule("foreign", "b"), resourceId: "r" },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await expect(
      adapter.execute({
        type: "resource.upsert",
        tenantId: "b",
        resource: { ...resource("r", "b"), defaultScheduleId: "s" },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    expect(await adapter.read.resources.get({ tenantId: "b", id: "r" })).toBeNull();
  });

  it("matches SQL override merging, parent versions, schedule deletion and assignment references", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: schedule() });
    await adapter.execute({
      type: "schedule.setOverrides",
      updatedAt: now,
      tenantId: "a",
      scheduleId: "s",
      overrides: [{ date: "2026-02-12", intervals: [{ start: "10:00", end: "11:00" }] }],
    });
    expect(await adapter.read.schedules.get({ tenantId: "a", id: "s" })).toMatchObject({
      version: 2,
      overrides: [
        { date: "2026-02-10", intervals: [] },
        { date: "2026-02-12", intervals: [{ start: "10:00", end: "11:00" }] },
      ],
    });
    await adapter.execute({
      type: "schedule.setOverrides",
      updatedAt: now,
      tenantId: "a",
      scheduleId: "s",
      overrides: [],
    });
    expect((await adapter.read.schedules.get({ tenantId: "a", id: "s" }))?.overrides).toHaveLength(
      2,
    );
    await adapter.execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: { ...bookingType(), assignments: [{ resourceId: "r", scheduleId: "s" }] },
    });
    expect(
      await adapter.execute({ type: "schedule.delete", tenantId: "a", scheduleId: "s" }),
    ).toEqual({ ok: false, reason: "conflict" });
    await adapter.execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: bookingType(),
    });
    expect(
      await adapter.execute({ type: "schedule.delete", tenantId: "a", scheduleId: "s" }),
    ).toEqual(ok);
    expect(
      await adapter.execute({ type: "schedule.delete", tenantId: "a", scheduleId: "s" }),
    ).toEqual({ ok: false, reason: "not_found" });
    expect(
      await adapter.execute({
        type: "schedule.setOverrides",
        updatedAt: now,
        tenantId: "a",
        scheduleId: "s",
        overrides: [],
      }),
    ).toEqual({ ok: false, reason: "not_found" });
  });

  it("isolates instances, colliding tenant IDs and tuple delimiter collisions", async () => {
    const adapter = memoryAdapter();
    for (const tenantId of ["a", "b"]) {
      await seed(adapter, tenantId);
      expect((await adapter.execute(create("b", tenantId))).ok).toBe(true);
    }
    await adapter.execute({
      type: "resource.upsert",
      tenantId: "a:r",
      resource: resource("x", "a:r"),
    });
    await adapter.execute({ type: "resource.upsert", tenantId: "a", resource: resource("r:x") });
    expect((await adapter.read.resources.list({ tenantId: "a", limit: 10 })).items).toHaveLength(2);
    expect((await adapter.read.resources.list({ tenantId: "b", limit: 10 })).items).toHaveLength(1);
    expect((await memoryAdapter().read.resources.list({ tenantId: "a", limit: 10 })).items).toEqual(
      [],
    );
    await expect(
      adapter.execute({ type: "resource.upsert", tenantId: "a", resource: resource("evil", "b") }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });
});

describe("memory booking commands (R1–R4, R6; N5–N7/D8)", () => {
  it("N5: serializes 20 overlapping creates with no failed claim or event residue", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        adapter.execute({ ...create(`b${index}`), idempotency: { ...claim, key: `key${index}` } }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual(
      Array.from({ length: 19 }, () => ({ ok: false, reason: "conflict" })),
    );
    expect(
      await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key1" }),
    ).toBeNull();
    expect(await adapter.read.events.list({ tenantId: "a", bookingId: "b1" })).toEqual({
      events: [],
    });
  });

  it("replays current state before stale mutation checks and mismatches hashes", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const command = { ...create(), idempotency: claim };
    const twins = await Promise.all(Array.from({ length: 10 }, () => adapter.execute(command)));
    expect(twins.filter((result) => result.ok && result.replayed)).toHaveLength(9);
    await adapter.execute(cancel());
    expect(await adapter.execute(command)).toEqual({
      ok: true,
      replayed: true,
      bookingId: "b",
      affected: 0,
    });
    expect(
      await adapter.execute({ ...command, idempotency: { ...claim, requestHash: "changed" } }),
    ).toEqual({ ok: false, reason: "idempotency_mismatch" });
    expect((await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.status).toBe("cancelled");
    expect((await adapter.read.events.list({ tenantId: "a", bookingId: "b" })).events).toHaveLength(
      2,
    );
  });

  it("expires at exact wall time and purges by inclusive tenant cutoff", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await seed(adapter, "b");
    await adapter.execute({ ...create(), idempotency: claim });
    await adapter.execute({ ...create("b", "b"), idempotency: claim });
    expect(
      await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }),
    ).toEqual({ ...claim, bookingId: "b" });
    vi.setSystemTime(claim.expiresAt);
    expect(
      await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }),
    ).toBeNull();
    await expect(
      adapter.execute({ ...create("expired"), idempotency: claim }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "idempotency_clock_skew" },
    });
    expect(
      await adapter.execute({ type: "idempotency.purgeExpired", tenantId: "a", before: now }),
    ).toEqual({ ...ok, affected: 0 });
    expect(
      await adapter.execute({
        type: "idempotency.purgeExpired",
        tenantId: "a",
        before: claim.expiresAt,
      }),
    ).toEqual(ok);
    expect(
      await adapter.execute({
        type: "idempotency.purgeExpired",
        tenantId: "b",
        before: claim.expiresAt,
      }),
    ).toEqual(ok);
  });

  it("replaces expired claims only on a successful command", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute({ ...create(), idempotency: claim });
    vi.setSystemTime(claim.expiresAt);
    const renewed = { ...claim, expiresAt: "2026-02-03T00:00:00.000Z" };
    expect(await adapter.execute({ ...create("loser"), idempotency: renewed })).toEqual({
      ok: false,
      reason: "conflict",
    });
    await adapter.execute(cancel());
    expect(await adapter.execute({ ...create("winner"), idempotency: renewed })).toMatchObject({
      ok: true,
      bookingId: "winner",
      replayed: false,
    });
  });

  it("N6/D8: ignores self-overlap, preserves identity and rolls back conflicts", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute(create());
    expect(await adapter.execute(reschedule())).toMatchObject({ ok: true });
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" })).toMatchObject({
      version: 2,
      startsAt: "2026-02-10T09:15:00.000Z",
      createdAt: now,
      metadata: { nested: { value: 1 } },
    });
    await adapter.execute(
      create("other", "a", "2026-02-10T10:00:00.000Z", "2026-02-10T10:30:00.000Z"),
    );
    const before = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
    expect(
      await adapter.execute({
        ...reschedule("b", "2026-02-10T10:00:00.000Z", "2026-02-10T10:30:00.000Z"),
        expectedVersion: 2,
        idempotency: claim,
      }),
    ).toEqual({ ok: false, reason: "conflict" });
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" })).toEqual(before);
    expect(
      await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }),
    ).toBeNull();
    await expect(
      adapter.execute({
        ...reschedule(),
        expectedVersion: 2,
        allocations: [
          allocation("2026-02-10T09:15:00.000Z", "2026-02-10T09:45:00.000Z", "different"),
        ],
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });

  it("N7/R2: cancellation releases ranges and re-enabling blocking checks exclusion", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute(create());
    await adapter.execute(cancel());
    await adapter.execute(create("other"));
    expect(
      await adapter.execute({
        ...cancel(),
        event: { ...cancel().event, id: "enable" },
        expectedVersion: 2,
        status: "confirmed",
        blocking: true,
        cancellation: null,
      }),
    ).toEqual({ ok: false, reason: "conflict" });
    expect((await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.status).toBe("cancelled");
    expect(await adapter.execute(cancel())).toEqual({ ok: false, reason: "version_mismatch" });
    expect(await adapter.execute(cancel("missing"))).toEqual({ ok: false, reason: "not_found" });
    expect(await adapter.execute(reschedule("missing"))).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await adapter.execute(reschedule())).toEqual({ ok: false, reason: "version_mismatch" });
  });

  it("R3: late duplicate event failure rolls back booking, claim and version", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute(create());
    const command = cancel();
    command.event.id = create().event.id;
    command.idempotency = claim;
    await expect(adapter.execute(command)).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" })).toMatchObject({
      status: "confirmed",
      version: 1,
    });
    expect(
      await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }),
    ).toBeNull();
    await expect(adapter.execute(create())).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  });
});

describe("memory reads, detachment and pagination", () => {
  it("detaches queued input, all aggregate reads, histories and claims", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const command = create();
    command.idempotency = claim;
    const pending = adapter.execute(command);
    command.booking.metadata = { changed: true };
    command.event.payload = { changed: true };
    await pending;
    const stored = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
    expect(stored?.metadata).toEqual({ nested: { value: 1 } });
    stored!.allocations[0]!.resourceId = "changed";
    stored!.attendees[0]!.name = "changed";
    stored!.metadata = {};
    const history = await adapter.read.events.list({ tenantId: "a", bookingId: "b" });
    history.events[0]!.payload = {};
    const readClaim = await adapter.read.idempotency.find({
      tenantId: "a",
      scope: "create",
      key: "key",
    });
    readClaim!.bookingId = "changed";
    expect(
      (await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.allocations[0]?.resourceId,
    ).toBe("r");
    expect(
      (await adapter.read.events.list({ tenantId: "a", bookingId: "b" })).events[0]?.payload,
    ).toEqual({ v: 1 });
    expect(
      (await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }))
        ?.bookingId,
    ).toBe("b");
    const page = await adapter.read.resources.list({ tenantId: "a", limit: 10 });
    page.items[0]!.name = "changed";
    expect((await adapter.read.resources.get({ tenantId: "a", id: "r" }))?.name).toBe("Host");
  });

  it("orders ID pages with filter-bound cursors and includes archived rows", async () => {
    const adapter = memoryAdapter();
    for (const id of ["z", "a", "é", "\u{10000}", "\uE000"]) {
      await adapter.execute({
        type: "resource.upsert",
        tenantId: "a",
        resource: { ...resource(id), archivedAt: now },
      });
    }
    const first = await adapter.read.resources.list({ tenantId: "a", kind: "person", limit: 2 });
    expect(first.items.map((row) => row.id)).toEqual(["a", "z"]);
    const second = await adapter.read.resources.list({
      tenantId: "a",
      kind: "person",
      limit: 10,
      cursor: first.nextCursor!,
    });
    expect(second.items.map((row) => row.id)).toEqual(["é", "\uE000", "\u{10000}"]);
    expect(second.nextCursor).toBeNull();
    for (const input of [
      { tenantId: "b", kind: "person" },
      { tenantId: "a", kind: "room" },
    ]) {
      await expect(
        adapter.read.resources.list({ ...input, cursor: first.nextCursor!, limit: 2 }),
      ).rejects.toMatchObject({ details: { reason: "invalid_cursor" } });
    }
    await expect(
      adapter.read.bookingTypes.list({ tenantId: "a", limit: 2, cursor: first.nextCursor! }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    for (const cursor of ["", "%", "a", "x".repeat(16385), btoa("{}")]) {
      await expect(
        adapter.read.resources.list({ tenantId: "a", cursor, limit: 2 }),
      ).rejects.toMatchObject({
        details: { reason: cursor === "" ? "invalid_input" : "invalid_cursor" },
      });
    }
    for (const limit of [0, -1, 1.5, 1001, NaN]) {
      await expect(adapter.read.resources.list({ tenantId: "a", limit })).rejects.toMatchObject({
        details: { reason: "invalid_limit" },
      });
    }
    expect((await adapter.read.resources.list({ tenantId: "a", limit: 1000 })).items).toHaveLength(
      5,
    );
  });

  it("intersects schedule filters, sorts children, and pages booking types", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const shared = schedule();
    shared.rules.push(
      { weekday: 1, start: "08:00", end: "08:30" },
      { weekday: 1, start: "08:00", end: "08:15" },
    );
    shared.overrides = [
      {
        date: "2026-02-12",
        intervals: [
          { start: "12:00", end: "13:00" },
          { start: "11:00", end: "12:00" },
        ],
      },
      { date: "2026-02-10", intervals: [] },
    ];
    await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: shared });
    await adapter.execute({
      type: "schedule.upsert",
      tenantId: "a",
      schedule: { ...schedule("personal"), resourceId: "r" },
    });
    expect(
      (
        await adapter.read.schedules.list({
          tenantId: "a",
          resourceId: "r",
          shared: true,
          limit: 10,
        })
      ).items,
    ).toEqual([]);
    expect(
      (await adapter.read.schedules.list({ tenantId: "a", shared: false, limit: 10 })).items[0]?.id,
    ).toBe("personal");
    const schedulePage = await adapter.read.schedules.list({ tenantId: "a", limit: 1 });
    expect(
      (
        await adapter.read.schedules.list({
          tenantId: "a",
          cursor: schedulePage.nextCursor!,
          limit: 1,
        })
      ).items[0]?.id,
    ).toBe("s");
    const stored = await adapter.read.schedules.get({ tenantId: "a", id: "s" });
    expect(stored?.rules.map((rule) => rule.end)).toEqual(["08:15", "08:30", "24:00"]);
    expect(stored?.overrides.map((override) => override.date)).toEqual([
      "2026-02-10",
      "2026-02-12",
    ]);
    await adapter.execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: bookingType("aa"),
    });
    const first = await adapter.read.bookingTypes.list({ tenantId: "a", limit: 1 });
    expect(first.items[0]?.id).toBe("aa");
    expect(
      (await adapter.read.bookingTypes.list({ tenantId: "a", cursor: first.nextCursor!, limit: 1 }))
        .items[0]?.id,
    ).toBe("bt");
  });

  it("C29–C31/I3: reads full blocked overlaps, touching boundaries, and stable booking pages", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const command = create("z");
    command.booking.allocations[0]!.blockedStartsAt = "2026-02-10T08:45:00.000Z";
    command.booking.allocations[0]!.blockedEndsAt = "2026-02-10T09:45:00.000Z";
    await adapter.execute(command);
    const other = create("a");
    other.booking.status = "cancelled";
    await adapter.execute(other);
    const first = await adapter.read.bookings.list({ tenantId: "a", limit: 1 });
    expect(first.items[0]?.id).toBe("a");
    expect(
      (await adapter.read.bookings.list({ tenantId: "a", limit: 1, cursor: first.nextCursor! }))
        .items[0]?.id,
    ).toBe("z");
    const range = { startsAt: "2026-02-10T09:15:00.000Z", endsAt: "2026-02-10T09:20:00.000Z" };
    expect(
      (
        await adapter.read.bookings.list({
          tenantId: "a",
          limit: 10,
          range,
          resourceId: "r",
          bookingTypeId: "bt",
          status: "confirmed",
        })
      ).items.map((row) => row.id),
    ).toEqual(["z"]);
    expect(
      (
        await adapter.read.bookings.list({
          tenantId: "a",
          limit: 10,
          range: { startsAt: end, endsAt: "2026-02-10T10:00:00.000Z" },
        })
      ).items,
    ).toEqual([]);
    const blockedInput = {
      tenantId: "a",
      resourceIds: ["r"],
      range: {
        startMs: Date.parse("2026-02-10T09:40:00.000Z"),
        endMs: Date.parse("2026-02-10T09:50:00.000Z"),
      },
    };
    expect(await adapter.read.bookings.findBlocking(blockedInput)).toEqual({
      blocked: [
        {
          resourceId: "r",
          bookingId: "z",
          startMs: Date.parse("2026-02-10T08:45:00.000Z"),
          endMs: Date.parse("2026-02-10T09:45:00.000Z"),
        },
      ],
    });
    expect(
      await adapter.read.bookings.findBlocking({
        ...blockedInput,
        range: {
          startMs: Date.parse("2026-02-10T09:45:00.000Z"),
          endMs: Date.parse("2026-02-10T09:50:00.000Z"),
        },
      }),
    ).toEqual({ blocked: [] });
    expect(await adapter.read.bookings.findBlocking({ ...blockedInput, resourceIds: [] })).toEqual({
      blocked: [],
    });
    expect(await adapter.read.bookings.findBlocking({ ...blockedInput, tenantId: "b" })).toEqual({
      blocked: [],
    });
  });

  it("R6: normalizes offset instants and defaults attendee roles", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const command = create("offset", "a", "2026-02-10T10:00:00+01:00", "2026-02-10T10:30:00+01:00");
    command.booking.attendees[0]!.timeZone = null;
    await adapter.execute(command);
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "offset" })).toMatchObject({
      startsAt: at,
      endsAt: end,
      attendees: [{ role: "attendee", timeZone: null }],
    });
  });
});

describe("memory compositions and invalid inputs", () => {
  it("isolates uncommitted writes and retains earlier writes after caught command failures", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    let escaped!: MemoryTransaction;
    const output = await adapter.transaction!(async (transaction) => {
      escaped = transaction;
      const options = { transaction };
      await adapter.execute(create(), options);
      expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" })).toBeNull();
      expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" }, options)).toMatchObject({
        id: "b",
      });
      expect(await adapter.execute(create("loser"), options)).toEqual({
        ok: false,
        reason: "conflict",
      });
      await expect(adapter.execute(create(), options)).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
      });
      await adapter.execute(cancel(), options);
      await adapter.execute(create("winner"), options);
      return { value: 42 };
    });
    expect(output).toEqual({ value: 42 });
    expect((await adapter.read.bookings.list({ tenantId: "a", limit: 10 })).items).toHaveLength(2);
    await expect(
      adapter.read.bookings.get({ tenantId: "a", id: "b" }, { transaction: escaped }),
    ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
    await expect(
      adapter.execute(create("escaped"), { transaction: escaped }),
    ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
  });

  it("rolls back composition, rejects foreign handles and queues independent writes", async () => {
    const adapter = memoryAdapter();
    const other = memoryAdapter();
    let entered!: () => void;
    const entry = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const composition = adapter.transaction!(async (transaction) => {
      await adapter.execute(
        { type: "resource.upsert", tenantId: "a", resource: resource("private") },
        { transaction },
      );
      await expect(
        other.read.resources.list({ tenantId: "a", limit: 10 }, { transaction }),
      ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
      await expect(
        other.execute(
          { type: "resource.upsert", tenantId: "a", resource: resource() },
          { transaction },
        ),
      ).rejects.toMatchObject({ details: { reason: "invalid_transaction" } });
      entered();
      await barrier;
      throw new Error("rollback");
    });
    await entry;
    const standalone = adapter.execute({
      type: "resource.upsert",
      tenantId: "a",
      resource: resource("committed"),
    });
    expect((await adapter.read.resources.list({ tenantId: "a", limit: 10 })).items).toEqual([]);
    release();
    await expect(composition).rejects.toThrow("rollback");
    expect(await standalone).toMatchObject({ ok: true });
    expect(
      (await adapter.read.resources.list({ tenantId: "a", limit: 10 })).items.map((row) => row.id),
    ).toEqual(["committed"]);
  });

  it("rejects unknown, malformed, cross-tenant, cyclic and invalid-time commands without writes", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const badCommands: unknown[] = [
      null,
      {},
      { type: "future.command", tenantId: "a" },
      { ...create(), event: { ...create().event, tenantId: "b" } },
      { ...create(), booking: { ...create().booking, allocations: [] } },
      { ...create(), booking: { ...create().booking, allocations: [allocation(), allocation()] } },
      { ...create(), booking: { ...create().booking, status: "future" } },
      { ...create(), booking: { ...create().booking, metadata: cyclic } },
      { ...cancel(), blocking: true },
      { type: "resource.upsert", tenantId: "a", resource: { ...resource(), name: "\u0000" } },
      { type: "resource.upsert", tenantId: "a", resource: { ...resource(), name: "\uD800" } },
      { type: "resource.upsert", tenantId: "a", resource: resource(), expectedVersion: -1 },

      {
        type: "resource.upsert",
        tenantId: "a",
        resource: { ...resource(), metadata: new Date(now) },
      },
      { type: "resource.upsert", tenantId: "a", resource: { ...resource(), updatedAt: "invalid" } },
      {
        type: "schedule.upsert",
        tenantId: "a",
        schedule: { ...schedule(), rules: [{ weekday: 0, start: "09:00", end: "10:00" }] },
      },
    ];
    for (const command of badCommands)
      await expect(adapter.execute(command as BookingCommand)).rejects.toHaveProperty("code");
    expect((await adapter.read.bookings.list({ tenantId: "a", limit: 10 })).items).toEqual([]);
    expect((await adapter.read.resources.get({ tenantId: "a", id: "r" }))?.version).toBe(1);
  });

  it("enforces unique slugs and tenant-local assignment and booking references", async () => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await adapter.execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: { ...bookingType(), slug: "visit" },
    });
    expect(
      await adapter.execute({
        type: "bookingType.upsert",
        tenantId: "a",
        bookingType: { ...bookingType("duplicate"), slug: "visit" },
      }),
    ).toEqual({ ok: false, reason: "slug_taken" });
    await expect(
      adapter.execute({
        type: "bookingType.upsert",
        tenantId: "a",
        bookingType: {
          ...bookingType(),
          assignments: [{ resourceId: "missing", scheduleId: null }],
        },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await expect(
      adapter.execute({
        type: "bookingType.upsert",
        tenantId: "a",
        bookingType: {
          ...bookingType(),
          assignments: [{ resourceId: "r", scheduleId: "missing" }],
        },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await expect(
      adapter.execute({ ...create(), booking: { ...create().booking, bookingTypeId: "missing" } }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    await expect(
      adapter.execute({
        ...create(),
        booking: { ...create().booking, allocations: [allocation(at, end, "missing")] },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
    expect(await adapter.read.bookingTypes.get({ tenantId: "a", id: "duplicate" })).toBeNull();
  });
});

it("binds every read to working state and rolls back configuration and purge with composition", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute({ ...create(), idempotency: claim });
  await expect(
    adapter.transaction!(async (transaction) => {
      const options = { transaction };
      await adapter.execute(
        { type: "schedule.upsert", tenantId: "a", schedule: schedule() },
        options,
      );
      await adapter.execute(
        { type: "bookingType.upsert", tenantId: "a", bookingType: bookingType("private") },
        options,
      );
      await adapter.execute(cancel(), options);
      expect((await adapter.read.resources.get({ tenantId: "a", id: "r" }, options))?.id).toBe("r");
      expect(
        (await adapter.read.resources.list({ tenantId: "a", limit: 10 }, options)).items,
      ).toHaveLength(1);
      expect((await adapter.read.schedules.get({ tenantId: "a", id: "s" }, options))?.id).toBe("s");
      expect(
        (await adapter.read.schedules.list({ tenantId: "a", limit: 10 }, options)).items.map(
          (item) => item.id,
        ),
      ).toEqual(["s", "zz-hours"]);
      expect(
        (await adapter.read.bookingTypes.get({ tenantId: "a", id: "private" }, options))?.id,
      ).toBe("private");
      expect(
        (await adapter.read.bookingTypes.list({ tenantId: "a", limit: 10 }, options)).items,
      ).toHaveLength(2);
      expect(
        (
          await adapter.read.bookings.list(
            { tenantId: "a", status: "cancelled", limit: 10 },
            options,
          )
        ).items,
      ).toHaveLength(1);
      expect(
        (await adapter.read.events.list({ tenantId: "a", bookingId: "b" }, options)).events,
      ).toHaveLength(2);
      expect(
        await adapter.read.bookings.findBlocking(
          {
            tenantId: "a",
            resourceIds: ["r"],
            range: { startMs: Date.parse(at), endMs: Date.parse(end) },
          },
          options,
        ),
      ).toEqual({ blocked: [] });
      expect(
        await adapter.read.idempotency.find(
          { tenantId: "a", scope: "create", key: "key" },
          options,
        ),
      ).not.toBeNull();
      await adapter.execute(
        { type: "idempotency.purgeExpired", tenantId: "a", before: claim.expiresAt },
        options,
      );
      // A future cutoff must not delete a live claim, even through a direct command.
      expect(
        await adapter.read.idempotency.find(
          { tenantId: "a", scope: "create", key: "key" },
          options,
        ),
      ).not.toBeNull();
      throw new Error("rollback all");
    }),
  ).rejects.toThrow("rollback all");
  expect(await adapter.read.schedules.get({ tenantId: "a", id: "s" })).toBeNull();
  expect(await adapter.read.bookingTypes.get({ tenantId: "a", id: "private" })).toBeNull();
  expect((await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.status).toBe("confirmed");
  expect((await adapter.read.events.list({ tenantId: "a", bookingId: "b" })).events).toHaveLength(
    1,
  );
  expect(
    await adapter.read.idempotency.find({ tenantId: "a", scope: "create", key: "key" }),
  ).not.toBeNull();
});

it("matches PostgreSQL cursor payload normalization and rejects malformed positions", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute(create());
  const payload = {
    v: 1,
    collection: "bookings",
    tenantId: "a",
    filters: { resourceId: null, bookingTypeId: null, status: null, startsAt: null, endsAt: null },
    after: { id: "a", startsAt: "2026-02-10T10:00:00+01:00" },
  };
  const cursor = Buffer.from(JSON.stringify(payload, null, 2)).toString("base64url");
  expect(
    (await adapter.read.bookings.list({ tenantId: "a", limit: 10, cursor })).items[0]?.id,
  ).toBe("b");
  const malformed: unknown[] = [
    { ...payload, after: { id: "b" } },
    { ...payload, after: { id: "b", startsAt: "2026-02-10T09:00Z" } },
    { ...payload, after: { id: "", startsAt: at } },
    { ...payload, after: { id: "b", startsAt: at, extra: true } },
    { ...payload, filters: { ...payload.filters, status: 3 } },
    {
      ...payload,
      collection: "resources",
      filters: { kind: null },
      after: { id: "b", extra: true },
    },
  ];
  for (const value of malformed) {
    const badCursor = Buffer.from(JSON.stringify(value)).toString("base64url");
    const read =
      (value as { collection: string }).collection === "resources"
        ? adapter.read.resources
        : adapter.read.bookings;
    await expect(read.list({ tenantId: "a", cursor: badCursor, limit: 10 })).rejects.toMatchObject({
      details: { reason: "invalid_cursor" },
    });
  }
});

it("keeps all resources atomic on a later allocation conflict and accepts touching buffers", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute({ type: "resource.upsert", tenantId: "a", resource: resource("second") });
  const existing = create();
  existing.booking.allocations = [allocation(at, end, "second")];
  await adapter.execute(existing);
  const multiResource = create("multi");
  multiResource.booking.allocations.push(allocation(at, end, "second"));
  multiResource.idempotency = claim;
  expect(await adapter.execute(multiResource)).toEqual({ ok: false, reason: "conflict" });
  expect(await adapter.read.bookings.get({ tenantId: "a", id: "multi" })).toBeNull();
  expect(await adapter.execute(create("first-resource"))).toMatchObject({ ok: true });
  expect(
    await adapter.execute(create("touching", "a", end, "2026-02-10T10:00:00.000Z")),
  ).toMatchObject({ ok: true });
});

it("rejects version overflow without changing state", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const command = create();
  command.booking.version = 2147483647;
  await adapter.execute(command);
  await expect(adapter.execute(cancel("b", 2147483647))).rejects.toMatchObject({
    code: "ADAPTER_ERROR",
  });
  expect((await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.version).toBe(2147483647);
});

it("DEC011: merges overrides with guarded versions and command timestamps", async () => {
  const adapter = memoryAdapter();
  await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: schedule() });
  const command: BookingCommand = {
    type: "schedule.setOverrides",
    updatedAt: now,
    tenantId: "a",
    scheduleId: "s",
    expectedVersion: 1,
    overrides: [{ date: "2026-02-12", intervals: [] }],
  };
  expect(await adapter.execute(command)).toMatchObject({ ok: true });
  expect(await adapter.read.schedules.get({ tenantId: "a", id: "s" })).toMatchObject({
    version: 2,
    updatedAt: "2026-02-01T00:00:00.001Z",
    overrides: [
      { date: "2026-02-10", intervals: [] },
      { date: "2026-02-12", intervals: [] },
    ],
  });
  expect(await adapter.execute(command)).toEqual({ ok: false, reason: "version_mismatch" });
  await adapter.execute({ ...command, expectedVersion: 2, overrides: [] });
  expect((await adapter.read.schedules.get({ tenantId: "a", id: "s" }))?.overrides).toHaveLength(2);
});

it("DEC011: requires and uses the operation instant for resource defaults", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const command: BookingCommand = {
    type: "schedule.upsert",
    tenantId: "a",
    schedule: schedule(),
    defaultForResourceId: "r",
  };
  await expect(adapter.execute(command)).rejects.toMatchObject({
    details: { reason: "command_invalid" },
  });
  await adapter.execute({ ...command, resourceUpdatedAt: at });
  expect((await adapter.read.resources.get({ tenantId: "a", id: "r" }))?.updatedAt).toBe(at);
});

it("DEC011: returns slug_taken and retains attendee input order past ten entries", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute({
    type: "bookingType.upsert",
    tenantId: "a",
    bookingType: { ...bookingType(), slug: "visit" },
  });
  expect(
    await adapter.execute({
      type: "bookingType.upsert",
      tenantId: "a",
      bookingType: { ...bookingType("other"), slug: "visit" },
    }),
  ).toEqual({ ok: false, reason: "slug_taken" });
  const command = create();
  command.booking.attendees = Array.from({ length: 14 }, (_, index) => ({
    ...command.booking.attendees[0]!,
    name: String(index),
  }));
  await adapter.execute(command);
  expect(
    (await adapter.read.bookings.get({ tenantId: "a", id: "b" }))?.attendees.map(
      (item) => item.name,
    ),
  ).toEqual(command.booking.attendees.map((item) => item.name));
});

it("DEC026: queues ten independent creates and nested compositions behind an active composition", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const entered = createBarrier();
  const barrier = createBarrier();
  const composition = adapter.transaction!(async (transaction) => {
    await adapter.execute(
      { type: "resource.upsert", tenantId: "a", resource: resource("private") },
      { transaction },
    );
    entered.resolve();
    await barrier.promise;
  });
  await entered.promise;

  const creates = Promise.allSettled(
    Array.from({ length: 10 }, (_, index) => adapter.execute(create(`race-${index}`))),
  );
  let nestedRan = false;
  const nested = Promise.allSettled([
    adapter.transaction!(async () => {
      nestedRan = true;
    }),
  ]);
  await vi.advanceTimersByTimeAsync(100);
  expect(nestedRan).toBe(false);
  expect((await adapter.read.bookings.list({ tenantId: "a", limit: 10 })).items).toEqual([]);
  barrier.resolve();
  await composition;

  const results = await creates;
  expect(results.filter((result) => result.status === "rejected")).toEqual([]);
  const fulfilled = results.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  expect(fulfilled.filter((result) => result.ok)).toHaveLength(1);
  expect(fulfilled.filter((result) => !result.ok)).toEqual(
    Array.from({ length: 9 }, () => ({ ok: false, reason: "conflict" })),
  );
  expect(await nested).toEqual([{ status: "fulfilled", value: undefined }]);
  expect(nestedRan).toBe(true);
  expect((await adapter.read.bookings.list({ tenantId: "a", limit: 10 })).items).toHaveLength(1);
});

it.each([false, true])(
  "DEC026: times out an unjoined write and remains usable after rollback=%s",
  async (rollback) => {
    const adapter = memoryAdapter({ lockTimeoutMs: 25 });
    const entered = createBarrier();
    const composition = adapter.transaction!(async (transaction) => {
      await adapter.execute(
        { type: "resource.upsert", tenantId: "a", resource: resource("joined") },
        { transaction },
      );
      const write = adapter.execute({
        type: "resource.upsert",
        tenantId: "a",
        resource: resource("unjoined"),
      });
      const timedOut = expect(write).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        retryable: true,
        details: { reason: "lock_timeout", value: "transaction" },
      });
      entered.resolve();
      await timedOut;

      if (rollback) throw new Error("rollback after timeout");

      await adapter.execute(
        { type: "resource.upsert", tenantId: "a", resource: resource("after-timeout") },
        { transaction },
      );
    });
    const settled = Promise.allSettled([composition]);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(24);
    expect(await adapter.read.resources.get({ tenantId: "a", id: "joined" })).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const [result] = await settled;
    if (rollback) {
      expect(result).toMatchObject({
        status: "rejected",
        reason: { message: "rollback after timeout" },
      });
    } else {
      expect(result).toEqual({ status: "fulfilled", value: undefined });
    }

    await adapter.transaction!(async (transaction) => {
      expect(
        await adapter.execute(
          { type: "resource.upsert", tenantId: "a", resource: resource("recovered") },
          { transaction },
        ),
      ).toMatchObject({ ok: true });
    });
    expect(await adapter.read.resources.get({ tenantId: "a", id: "unjoined" })).toBeNull();
    expect(await adapter.read.resources.get({ tenantId: "a", id: "recovered" })).not.toBeNull();
    expect((await adapter.read.resources.get({ tenantId: "a", id: "joined" })) === null).toBe(
      rollback,
    );
  },
);

it("DEC026: nested transactions time out after the default 5000 ms without running later", async () => {
  const adapter = memoryAdapter();
  const entered = createBarrier();
  let nestedRan = false;
  let finished = false;
  const composition = adapter.transaction!(async () => {
    const nested = adapter.transaction!(async () => {
      nestedRan = true;
    });
    const timedOut = expect(nested).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      retryable: true,
      details: { reason: "lock_timeout" },
    });
    entered.resolve();
    await timedOut;
    finished = true;
  });
  const settled = Promise.allSettled([composition]);
  await entered.promise;
  await vi.advanceTimersByTimeAsync(4999);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await settled).toEqual([{ status: "fulfilled", value: undefined }]);
  expect(finished).toBe(true);

  await adapter.transaction!(async () => undefined);
  expect(nestedRan).toBe(false);
});

it("DEC026: keeps later callers behind the composition after an earlier waiter times out", async () => {
  const adapter = memoryAdapter({ lockTimeoutMs: 25 });
  const entered = createBarrier();
  const barrier = createBarrier();
  const composition = adapter.transaction!(async () => {
    entered.resolve();
    await barrier.promise;
  });
  await entered.promise;
  const expired = expect(
    adapter.execute({
      type: "resource.upsert",
      tenantId: "a",
      resource: resource("expired"),
    }),
  ).rejects.toMatchObject({ details: { reason: "lock_timeout" } });
  await vi.advanceTimersByTimeAsync(10);

  const later = adapter.execute({
    type: "resource.upsert",
    tenantId: "a",
    resource: resource("later"),
  });
  await vi.advanceTimersByTimeAsync(15);
  await expired;
  expect((await adapter.read.resources.list({ tenantId: "a", limit: 10 })).items).toEqual([]);
  barrier.resolve();
  await composition;
  expect(await later).toMatchObject({ ok: true });
  expect(
    (await adapter.read.resources.list({ tenantId: "a", limit: 10 })).items.map((item) => item.id),
  ).toEqual(["later"]);
});

it.each([0, -1, 1.5, NaN, Infinity, 2147483648])(
  "rejects invalid memory lock timeout %s",
  (lockTimeoutMs) => {
    expect(() => memoryAdapter({ lockTimeoutMs })).toThrow(
      expect.objectContaining({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_input", value: "lockTimeoutMs" },
      }),
    );
  },
);

it("MP7: checks conflicts and references per sorted resource", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute(create());
  const command = create("other");
  command.booking.allocations.push(allocation(at, end, "z-missing"));
  expect(await adapter.execute(command)).toEqual({ ok: false, reason: "conflict" });
});

it("MP7: checks guarded versions before duplicate override semantics", async () => {
  const adapter = memoryAdapter();
  const value = schedule();
  value.overrides.push(value.overrides[0]!);
  const command: BookingCommand = {
    type: "schedule.upsert",
    tenantId: "a",
    schedule: value,
    expectedVersion: 1,
  };
  expect(await adapter.execute(command)).toEqual({ ok: false, reason: "not_found" });
  await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: schedule() });
  expect(await adapter.execute({ ...command, expectedVersion: 2 })).toEqual({
    ok: false,
    reason: "version_mismatch",
  });
  expect(await adapter.execute({ ...command, expectedVersion: 0 })).toEqual({
    ok: false,
    reason: "version_mismatch",
  });
});

it("MP8: strips unknown entity and child properties without stripping JSON metadata", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const command = create();
  Object.assign(command.booking, { extra: true });
  Object.assign(command.booking.allocations[0]!, { extra: true });
  Object.assign(command.booking.attendees[0]!, { extra: true });
  Object.assign(command.event, { extra: true });
  await adapter.execute(command);
  const stored = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
  expect(stored).not.toHaveProperty("extra");
  expect(stored?.allocations[0]).not.toHaveProperty("extra");
  expect(stored?.attendees[0]).not.toHaveProperty("extra");
  expect(
    (await adapter.read.events.list({ tenantId: "a", bookingId: "b" })).events[0],
  ).not.toHaveProperty("extra");
});

it("MP9: normalizes JSON undefined, Date and negative zero like jsonb", async () => {
  const adapter = memoryAdapter();
  const value = resource();
  Object.assign(value.metadata, {
    absent: undefined,
    at: new Date(now),
    zero: -0,
    items: [undefined],
  });
  await adapter.execute({ type: "resource.upsert", tenantId: "a", resource: value });
  const stored = (await adapter.read.resources.get({ tenantId: "a", id: "r" }))!;
  expect(stored.metadata).toEqual({ nested: { value: 1 }, at: now, zero: 0, items: [null] });
  expect(Object.is(stored.metadata.zero, -0)).toBe(false);
});

it("CC10/MP11: validates read shapes, text and field paths", async () => {
  const adapter = memoryAdapter();
  const cases: [() => Promise<unknown>, string, string][] = [
    [() => adapter.read.events.list(null as never), "invalid_input", "input"],
    [() => adapter.read.resources.get({ tenantId: "a", id: "\u0000" }), "invalid_text", "id"],
    [
      () => adapter.read.resources.list({ tenantId: "a", limit: 10, kind: 1 as never }),
      "invalid_input",
      "kind",
    ],
    [
      () =>
        adapter.read.bookings.findBlocking({
          tenantId: "a",
          resourceIds: "r" as never,
          range: { startMs: 0, endMs: 1 },
        }),
      "invalid_input",
      "resourceIds",
    ],
    [
      () =>
        adapter.read.bookings.findBlocking({
          tenantId: "a",
          resourceIds: [],
          range: { startMs: 1, endMs: 0 },
        }),
      "invalid_interval",
      "range",
    ],
    [
      () =>
        adapter.read.bookings.list({
          tenantId: "a",
          limit: 10,
          range: { startsAt: end, endsAt: at },
        }),
      "invalid_interval",
      "range",
    ],
  ];
  for (const [read, reason, value] of cases) {
    await expect(read()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value },
    });
  }
});

it("MP12: never deep-clones the store for a command or composition", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const clone = vi.spyOn(globalThis, "structuredClone");
  try {
    await adapter.execute({ type: "resource.upsert", tenantId: "a", resource: resource("other") });
    await adapter.transaction!(async (transaction) => {
      await adapter.execute(
        { type: "resource.upsert", tenantId: "a", resource: resource("joined") },
        { transaction },
      );
    });
    expect(
      clone.mock.calls.some(
        ([value]) =>
          typeof value === "object" &&
          value !== null &&
          "resources" in value &&
          value.resources instanceof Map,
      ),
    ).toBe(false);
  } finally {
    clone.mockRestore();
  }
});

it("MP8: strips unknown configuration fields and children while retaining metadata", async () => {
  const adapter = memoryAdapter();
  const host = Object.assign(resource(), { extra: true });
  const hours = Object.assign(schedule(), { extra: true });
  Object.assign(hours.rules[0]!, { extra: true });
  Object.assign(hours.overrides[0]!, { extra: true });
  const visit = Object.assign(bookingType(), { extra: true });
  Object.assign(visit.assignments[0]!, { extra: true });
  await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: hours });
  await adapter.execute({
    type: "resource.upsert",
    tenantId: "a",
    resource: Object.assign(host, { defaultScheduleId: "s" }),
  });
  await adapter.execute({ type: "bookingType.upsert", tenantId: "a", bookingType: visit });

  const storedHost = await adapter.read.resources.get({ tenantId: "a", id: "r" });
  const storedHours = await adapter.read.schedules.get({ tenantId: "a", id: "s" });
  const storedVisit = await adapter.read.bookingTypes.get({ tenantId: "a", id: "bt" });
  expect(storedHost).not.toHaveProperty("extra");
  expect(storedHost?.metadata).toEqual(host.metadata);
  expect(storedHours).not.toHaveProperty("extra");
  expect(storedHours?.rules[0]).not.toHaveProperty("extra");
  expect(storedHours?.overrides[0]).not.toHaveProperty("extra");
  expect(storedVisit).not.toHaveProperty("extra");
  expect(storedVisit?.assignments[0]).not.toHaveProperty("extra");
  expect(storedVisit?.bookingWindow).toEqual({ kind: "rolling", days: 365 });
});

it("CC10: rejects lone surrogates, malformed filters and invalid numeric ranges with exact paths", async () => {
  const adapter = memoryAdapter();
  const checks: [() => Promise<unknown>, string, string][] = [
    [() => adapter.read.resources.get({ tenantId: "\ud800", id: "r" }), "invalid_text", "tenantId"],
    [
      () =>
        adapter.read.bookings.findBlocking({
          tenantId: "a",
          resourceIds: ["r", "\ud800"],
          range: { startMs: 0, endMs: 1 },
        }),
      "invalid_text",
      "resourceIds[1]",
    ],
    [
      () =>
        adapter.read.bookings.findBlocking({
          tenantId: "a",
          resourceIds: [],
          range: { startMs: NaN, endMs: 1 },
        }),
      "invalid_instant",
      "range.startMs",
    ],
    [
      () => adapter.read.schedules.list({ tenantId: "a", limit: 1, shared: 0 as never }),
      "invalid_input",
      "shared",
    ],
    [
      () => adapter.read.bookings.list({ tenantId: "a", limit: 1, status: 1 as never }),
      "invalid_input",
      "status",
    ],
  ];
  for (const [read, reason, value] of checks) {
    await expect(read()).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value },
    });
  }
});

it("WP1/WP2: assigns causal sequence and clamps equal and lagging clocks", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const command = create();
  command.booking.updatedAt = at;
  await adapter.execute(command);
  await adapter.execute(reschedule());
  await adapter.execute(cancel("b", 2));
  const history = await adapter.read.events.list({ tenantId: "a", bookingId: "b" });
  expect(history.events.map((event) => [event.sequence, event.at])).toEqual([
    [1, at],
    [2, "2026-02-10T09:00:00.001Z"],
    [3, "2026-02-10T09:00:00.002Z"],
  ]);
  const stored = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
  expect(stored?.updatedAt).toBe(history.events[2]?.at);
  expect(stored?.cancellation?.at).toBe(stored?.updatedAt);
});

it("RR6: overrides use operation time and clamp lagging clocks", async () => {
  const adapter = memoryAdapter();
  await adapter.execute({ type: "schedule.upsert", tenantId: "a", schedule: schedule() });
  for (const updatedAt of [at, now]) {
    await adapter.execute({
      type: "schedule.setOverrides",
      tenantId: "a",
      scheduleId: "s",
      updatedAt,
      overrides: [],
    });
  }
  expect((await adapter.read.schedules.get({ tenantId: "a", id: "s" }))?.updatedAt).toBe(
    "2026-02-10T09:00:00.001Z",
  );
});

it.each(["window", "duration", "bufferBefore", "bufferAfter"])(
  "AV1/RR7: rejects excessive command %s without writes",
  async (field) => {
    const adapter = memoryAdapter();
    await seed(adapter);
    const value = bookingType();
    if (field === "window") value.bookingWindow.days = 3661;
    else if (field === "duration") value.durationMinutes = 527041;
    else if (field === "bufferBefore") value.bufferBeforeMinutes = 527041;
    else value.bufferAfterMinutes = 527041;
    await expect(
      adapter.execute({ type: "bookingType.upsert", tenantId: "a", bookingType: value }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
    expect(
      (await adapter.read.bookingTypes.get({ tenantId: "a", id: "bt" }))?.durationMinutes,
    ).toBe(30);
  },
);

function nestedMetadata(depth: number): Resource["metadata"] {
  let value: Resource["metadata"] = {};
  for (let index = 1; index < depth; index++) value = { child: value };
  return value;
}

it.each([false, true])("bounds memory metadata diagnostics (too deep=%s)", async (tooDeep) => {
  const adapter = memoryAdapter();
  const value = resource();
  const key = "x".repeat(100_000);
  value.metadata = { [key]: "\u0000" };
  if (tooDeep) {
    value.metadata = {};
    for (let index = 0; index < 65; index++) value.metadata = { [key]: value.metadata };
  }
  const error: unknown = await adapter
    .execute({ type: "resource.upsert", tenantId: "a", resource: value })
    .catch((error: unknown) => error);
  expect(error).toBeInstanceOf(BookingError);
  const details = (error as BookingError).details!;
  expect(details.reason).toBe(tooDeep ? "metadata_too_deep" : "invalid_text");
  expect(details.value as string).toMatch(/^command\.resource\.metadata\./);
  expect((details.value as string).length).toBeLessThanOrEqual(1024);
  if (tooDeep) {
    expect(details.path).toHaveLength(32);
    expect((details.path as string[]).every((segment) => segment.length <= 64)).toBe(true);
  }
  expect(JSON.stringify(details).length).toBeLessThan(4096);
  expect(await adapter.read.resources.get({ tenantId: "a", id: "r" })).toBeNull();
});

it("AB3: accepts depth 64 and rejects depth 65 and extreme metadata before storage", async () => {
  const adapter = memoryAdapter();
  const value = resource();
  value.metadata = nestedMetadata(64);
  await adapter.execute({ type: "resource.upsert", tenantId: "a", resource: value });
  expect((await adapter.read.resources.get({ tenantId: "a", id: "r" }))?.metadata).toEqual(
    value.metadata,
  );
  for (const depth of [65, 100000]) {
    value.metadata = nestedMetadata(depth);
    await expect(
      adapter.execute({ type: "resource.upsert", tenantId: "a", resource: value }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "metadata_too_deep" },
    });
  }
});

it("AB3: wraps read clone failures in adapterError", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const clone = vi.spyOn(globalThis, "structuredClone").mockImplementation(() => {
    throw new RangeError("private clone failure");
  });
  try {
    await expect(adapter.read.resources.get({ tenantId: "a", id: "r" })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "row_decode_failed" },
    });
    await expect(adapter.read.resources.list({ tenantId: "a", limit: 10 })).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: { reason: "row_decode_failed" },
    });
  } finally {
    clone.mockRestore();
  }
});

it.each([now, "2026-01-31T23:59:59.999Z"])(
  "RR4: rejects expiry at or before command time %s",
  async (expiresAt) => {
    const adapter = memoryAdapter();
    await seed(adapter);
    await expect(
      adapter.execute({ ...create(), idempotency: { ...claim, expiresAt } }),
    ).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "idempotency_clock_skew", value: "command.idempotency.expiresAt" },
    });
    expect(await adapter.read.bookings.get({ tenantId: "a", id: "b" })).toBeNull();
  },
);

it(
  "MP12: creates 20000 indexed allocations within a generous time bound",
  { retry: 2, timeout: 120000 },
  async () => {
    vi.useRealTimers();
    const adapter = memoryAdapter();
    await seed(adapter);
    const started = performance.now();
    for (let index = 0; index < 20000; index++) {
      const startsAt = new Date(Date.parse(at) + index * 1800000).toISOString();
      const endsAt = new Date(Date.parse(startsAt) + 1800000).toISOString();
      expect(await adapter.execute(create(`perf-${index}`, "a", startsAt, endsAt))).toMatchObject({
        ok: true,
      });
    }
    expect(performance.now() - started).toBeLessThan(12000);
  },
);

it("MP12: indexed reads and conflicts survive rotations, removals and rollback", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  const indices = [10, 4, 7, 1, 13, 16, 19, 22, 25, 28, 31, 34];
  const start = (index: number) => new Date(Date.parse(at) + index * 1800000).toISOString();
  for (const index of indices) {
    await adapter.execute(create(String(index), "a", start(index), start(index + 1)));
  }
  const query = () =>
    adapter.read.bookings.findBlocking({
      tenantId: "a",
      resourceIds: ["r", "r"],
      range: { startMs: Date.parse(at), endMs: Date.parse(start(40)) },
    });
  const before = await query();
  expect(before.blocked.map((range) => range.bookingId)).toEqual(
    [...indices].sort((a, b) => a - b).map(String),
  );
  await expect(
    adapter.transaction!(async (transaction) => {
      await adapter.execute(cancel("10"), { transaction });
      throw new Error("rollback index");
    }),
  ).rejects.toThrow("rollback index");
  expect(await query()).toEqual(before);
  for (const index of indices) {
    await adapter.execute(cancel(String(index)));
    expect(
      await adapter.execute(create(`replacement-${index}`, "a", start(index), start(index + 1))),
    ).toMatchObject({ ok: true });
    expect(
      await adapter.execute(create(`conflict-${index}`, "a", start(index), start(index + 1))),
    ).toEqual({ ok: false, reason: "conflict" });
  }
  expect((await query()).blocked.map((range) => range.bookingId)).toEqual(
    [...indices].sort((a, b) => a - b).map((index) => `replacement-${index}`),
  );
});

it("WP2: rescheduling a cancelled booking retains its stored cancellation timestamp like PostgreSQL", async () => {
  const adapter = memoryAdapter();
  await seed(adapter);
  await adapter.execute(create());
  await adapter.execute(cancel());
  const cancelled = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
  await adapter.execute({ ...reschedule(), expectedVersion: 2 });
  const moved = await adapter.read.bookings.get({ tenantId: "a", id: "b" });
  expect(moved?.cancellation).toEqual(cancelled?.cancellation);
  expect(moved?.updatedAt).toBe("2026-02-01T00:00:00.002Z");
});
