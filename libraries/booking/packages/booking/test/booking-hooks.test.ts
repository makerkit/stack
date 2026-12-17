import { expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import type { BookingHooks } from "../src/hooks.ts";
import { memoryAdapter } from "../src/memory.ts";

const start = "2099-01-02T09:00:00Z";
const candidate = { bookingTypeId: "visit", startsAt: start };

async function setup(hooks: BookingHooks, adapter = memoryAdapter()) {
  const client = createBooking({
    adapter,
    hooks,
    clock: { now: () => new Date("2099-01-01T00:00:00Z") },
  }).forTenant("default");
  await client.resources.create({ id: "host", kind: "person", name: "Host" });
  await client.schedules.create({
    name: "Hours",
    timeZone: "UTC",
    isDefault: true,
    resourceId: "host",
    rules: [],
    overrides: [
      { date: "2099-01-02", intervals: [{ start: "09:00", end: "13:00" }] },
      { date: "2099-01-03", intervals: [{ start: "09:00", end: "13:00" }] },
    ],
  });
  await client.bookingTypes.create({
    id: "visit",
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: "host" }],
  });
  return client;
}

it("uses detached policy inputs, enriches metadata, and skips hooks on idempotent replay", async () => {
  const before = vi.fn<NonNullable<NonNullable<BookingHooks["before"]>["booking.create"]>>(
    async (input, context) => {
      expect(context.tenantId).toBe("default");
      expect(await context.bookings.list({})).toEqual({ items: [], nextCursor: null });
      input.startsAt = "2099-01-03T12:00:00Z";
      input.attendees![0]!.name = "Changed copy";
      return { metadata: { approved: true } };
    },
  );
  let observedStatus: string | undefined;
  const after = vi.fn<NonNullable<NonNullable<BookingHooks["after"]>["booking.created"]>>(
    async (booking, context) => {
      observedStatus = (await context.bookings.get({ id: booking.id })).status;
      booking.metadata = { approved: false };
      throw new Error("notification failed");
    },
  );
  const client = await setup({
    before: { "booking.create": before },
    after: { "booking.created": after },
  });
  const request = {
    ...candidate,
    metadata: { approved: false },
    attendees: [{ name: "Guest", email: "guest@example.com" }],
    idempotencyKey: "create-1",
  };
  const booking = await client.bookings.create(request);
  expect(booking.startsAt).toBe("2099-01-02T09:00:00.000Z");
  expect(booking.metadata).toEqual({ approved: true });
  expect(observedStatus).toBe("confirmed");
  expect(booking.attendees[0]?.name).toBe("Guest");
  expect(await client.bookings.create(request)).toEqual(booking);
  expect(before).toHaveBeenCalledTimes(1);
  expect(after).toHaveBeenCalledTimes(1);
});

it("vetoes before writing and preserves the original error", async () => {
  const denied = new Error("Guests must be members");
  const after = vi.fn();
  const client = await setup({
    before: {
      "booking.create": () => {
        throw denied;
      },
    },
    after: { "booking.created": after },
  });
  await expect(client.bookings.create({ ...candidate, idempotencyKey: "denied" })).rejects.toBe(
    denied,
  );
  expect((await client.bookings.list({})).items).toEqual([]);
  expect(after).not.toHaveBeenCalled();
});

it("flushes nested hooks only after commit and discards callbacks on rollback", async () => {
  const records: unknown[] = [];
  const client = await setup({
    after: {
      "booking.created": async (booking, ctx) => {
        const visible = await ctx.bookings.get({ id: booking.id });
        records.push([booking.metadata.marker, visible.metadata.marker]);
      },
    },
  });
  await expect(
    client.transaction(async (scoped) => {
      await scoped.bookings.create(candidate);
      expect(records).toEqual([]);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(records).toEqual([]);
  await client.transaction(async (scoped) => {
    await scoped.forTenant("default").transaction(async (nested) => {
      const booking = await nested.bookings.create({
        ...candidate,
        metadata: { marker: "committed" },
      });
      booking.metadata = { marker: "changed by caller" };
    });
    expect(records).toEqual([]);
  });
  expect(records).toEqual([["committed", "committed"]]);
});

it("excludes discarded attempts when the adapter retries the owned transaction", async () => {
  const adapter = memoryAdapter();
  const transaction = adapter.transaction!.bind(adapter);
  let callbacks = 0;
  const retry = new Error("retry");
  adapter.transaction = async (fn) => {
    try {
      await transaction(async (tx) => {
        await fn(tx);
        throw retry;
      });
    } catch (error) {
      if (error !== retry) throw error;
    }
    return transaction(fn);
  };
  const after = vi.fn();
  const client = await setup({ after: { "booking.created": after } }, adapter);
  await client.transaction(async (scoped) => {
    callbacks++;
    return scoped.bookings.create(candidate);
  });
  expect(callbacks).toBe(2);
  expect(after).toHaveBeenCalledTimes(1);
});

it("rejects a matching after hook on externally owned transactions before writing", async () => {
  const adapter = memoryAdapter();
  const before = vi.fn();
  const client = await setup(
    { before: { "booking.create": before }, after: { "booking.created": vi.fn() } },
    adapter,
  );
  await adapter.transaction!(async (transaction) => {
    await expect(client.bookings.create(candidate, { transaction })).rejects.toMatchObject({
      details: { reason: "after_hook_transaction_unsupported" },
    });
    await expect(
      client.transaction((scoped) => scoped.bookings.create(candidate), { transaction }),
    ).rejects.toMatchObject({
      details: { reason: "after_hook_transaction_unsupported" },
    });
  });
  expect(before).not.toHaveBeenCalled();
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("runs series policy before the transaction and emits per-member callbacks only on commit", async () => {
  const seen: string[] = [];
  const after = vi.fn();
  const client = await setup({
    before: {
      "booking.create": (input) => {
        seen.push(String(input.startsAt));
      },
    },
    after: { "booking.created": after },
  });
  const blocker = await client.bookings.create({ ...candidate, startsAt: "2099-01-03T09:00:00Z" });
  const request = {
    ...candidate,
    recurrence: { frequency: "daily", count: 2, timeZone: "UTC" } as const,
    idempotencyKey: "series",
  };
  after.mockClear();
  seen.length = 0;
  await expect(client.bookings.createRecurring(request)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
  });
  expect(seen).toEqual(["2099-01-02T09:00:00.000Z", "2099-01-03T09:00:00.000Z"]);
  expect(after).not.toHaveBeenCalled();
  await client.bookings.cancel({ id: blocker.id });
  const result = await client.bookings.createRecurring(request);
  expect(await client.bookings.createRecurring(request)).toEqual(result);
  expect(after.mock.calls.map(([booking]) => booking.id)).toEqual(
    result.bookings.map(({ id }) => id),
  );
});

it("replays a concurrent winner even if the losing request is vetoed", async () => {
  let entered!: () => void;
  let release!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const winnerCommitted = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const after = vi.fn();
  const client = await setup({
    before: {
      "booking.create": async () => {
        if (++calls === 1) {
          entered();
          await winnerCommitted;
          throw new Error("Policy changed");
        }
      },
    },
    after: { "booking.created": after },
  });
  const request = { ...candidate, idempotencyKey: "racing" };
  const loser = client.bookings.create(request);
  await firstEntered;
  try {
    const winner = await client.bookings.create(request);
    release();
    await expect(loser).resolves.toEqual(winner);
    expect(after).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await loser.catch(() => {});
  }
});

it("rejects an enrichment result with no metadata instead of clearing it", async () => {
  const client = await setup({
    before: { "booking.create": () => ({}) as { metadata: { approved: boolean } } },
  });
  await expect(client.bookings.create(candidate)).rejects.toMatchObject({
    details: { reason: "invalid_hook", path: ["hooks", "before", "metadata"] },
  });
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("emits distinct hold, confirmation, reschedule, cancellation and expiry callbacks", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2099-01-01T00:00:00.000Z"));
  try {
    const events: unknown[] = [];
    const client = await setup({
      before: { "booking.hold": () => ({ metadata: { policy: "hold" } }) },
      after: {
        "booking.held": (booking) => {
          events.push(["held", booking.metadata.policy]);
        },
        "booking.confirmed": (booking) => {
          events.push(booking.status);
        },
        "booking.rescheduled": (booking) => {
          events.push(booking.startsAt);
        },
        "booking.cancelled": (booking) => {
          events.push(booking.status);
        },
        "booking.expired": (booking) => {
          events.push(booking.status);
        },
      },
    });
    const first = await client.bookings.hold({ ...candidate, ttlMinutes: 1 });
    await client.bookings.confirm({ id: first.id, idempotencyKey: "confirm" });
    await client.bookings.confirm({ id: first.id, idempotencyKey: "confirm" });
    await client.bookings.reschedule({ id: first.id, startsAt: "2099-01-02T10:00:00Z" });
    await client.bookings.cancel({ id: first.id });
    await client.bookings.hold({ ...candidate, ttlMinutes: 1 });
    vi.setSystemTime(new Date("2099-01-01T00:01:00.000Z"));
    await expect(client.maintenance.expireHolds()).resolves.toEqual({ expired: 1 });
    expect(events).toEqual([
      ["held", "hold"],
      "confirmed",
      "2099-01-02T10:00:00.000Z",
      "cancelled",
      ["held", "hold"],
      "expired",
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("validates the closed hook registry and snapshots it at client construction", async () => {
  const adapter = memoryAdapter();
  expect(() =>
    createBooking({ adapter, hooks: { unexpected: {} } as BookingHooks }).forTenant("default"),
  ).toThrow(
    expect.objectContaining({
      details: { reason: "invalid_hook", value: "string", path: ["hooks", "unexpected"] },
    }),
  );
  expect(() =>
    createBooking({
      adapter,
      hooks: { before: { "booking.unknown": vi.fn() } } as BookingHooks,
    }).forTenant("default"),
  ).toThrow(
    expect.objectContaining({
      details: {
        reason: "invalid_hook",
        value: "string",
        path: ["hooks", "before", "booking.unknown"],
      },
    }),
  );
  const before = vi.fn();
  const hooks: BookingHooks = { before: { "booking.create": before } };
  const client = await setup(hooks, adapter);
  delete hooks.before?.["booking.create"];
  await client.bookings.create(candidate);
  expect(before).toHaveBeenCalledTimes(1);
});

it("keeps before reads within the joined transaction and tenant", async () => {
  const adapter = memoryAdapter();
  const results: unknown[] = [];
  const client = await setup(
    {
      before: {
        "booking.reschedule": async ({ id }, context) => {
          const selector = { id, tenantId: "another-tenant" };
          const current = await context.bookings.get(selector);
          results.push([context.tenantId, current.tenantId, current.id]);
        },
      },
    },
    adapter,
  );
  await adapter.transaction!(async (transaction) => {
    const booked = await client.bookings.create(candidate, { transaction });
    await client.bookings.reschedule(
      { id: booked.id, startsAt: "2099-01-02T10:00:00Z" },
      { transaction },
    );
    expect(results).toEqual([["default", "default", booked.id]]);
  });
});

it.each(["create", "reschedule", "hold", "confirm", "approve"] as const)(
  "returns the fresh %s transition to the caller and after hook when the booking changes before hydration",
  async (method) => {
    const adapter = memoryAdapter();
    const notified = vi.fn();
    const events = {
      create: "created",
      reschedule: "rescheduled",
      hold: "held",
      confirm: "confirmed",
      approve: "approved",
    } as const;
    const client = await setup({ after: { [`booking.${events[method]}`]: notified } }, adapter);
    if (method === "approve")
      await client.bookingTypes.update({ id: "visit", requiresConfirmation: true });
    let original: Awaited<ReturnType<typeof client.bookings.create>> | undefined;
    if (method === "reschedule" || method === "approve")
      original = await client.bookings.create(candidate);
    if (method === "confirm")
      original = await client.bookings.hold({ ...candidate, ttlMinutes: 60 });
    const write = adapter.execute.bind(adapter);
    let advanced = false;
    vi.spyOn(adapter, "execute").mockImplementation(async (command, options) => {
      const outcome = await write(command, options);
      if (!advanced && outcome.ok && outcome.bookingId) {
        advanced = true;
        const id = outcome.bookingId;
        if (method === "hold") await client.bookings.confirm({ id });
        else await client.bookings.cancel({ id });
      }
      return outcome;
    });
    const move = "2099-01-03T10:00:00.000Z";
    const key = "same-operation";
    async function mutate() {
      switch (method) {
        case "create":
          return client.bookings.create({ ...candidate, idempotencyKey: key });
        case "hold":
          return client.bookings.hold({ ...candidate, ttlMinutes: 60, idempotencyKey: key });
        case "reschedule":
          return client.bookings.reschedule({
            id: original!.id,
            startsAt: move,
            idempotencyKey: key,
          });
        case "approve":
          return client.bookings.approve({ id: original!.id, idempotencyKey: key });
        case "confirm":
          return client.bookings.confirm({ id: original!.id, idempotencyKey: key });
      }
    }
    const result = await mutate();
    const version = original === undefined ? 1 : 2;
    const { events: history } = await client.bookings.history({ id: result.id });
    expect(result).toMatchObject({
      version,
      status: method === "hold" ? "held" : "confirmed",
      updatedAt: history[version - 1]!.at,
      startsAt: method === "reschedule" ? move : "2099-01-02T09:00:00.000Z",
      cancellation: null,
    });
    if (method === "confirm" || method === "hold") expect(result.holdExpiresAt).toBeDefined();
    if (method === "approve") expect(result.approvalRequired).toBe(true);
    expect(notified.mock.calls[0]?.[0]).toEqual(result);
    const initialStatus = {
      create: "confirmed",
      reschedule: "confirmed",
      hold: "held",
      confirm: "held",
      approve: "pending",
    } as const;
    expect(history[0]!.payload.status).toBe(initialStatus[method]);
    const current = await client.bookings.get({ id: result.id });
    expect(current.version).toBe(version + 1);
    expect(await mutate()).toEqual(current);
    expect(notified).toHaveBeenCalledTimes(1);
  },
);
