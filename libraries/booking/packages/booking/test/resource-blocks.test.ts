import { expect, it } from "vite-plus/test";
import { createBooking, type AssignmentInput } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

const at = (time: string) => `2099-01-04T${time}:00.000Z`;
const resourceId = "host";
const bookingTypeId = "visit";
const range = { from: at("09:00"), to: at("15:00") };
const visit = (time: string) => ({ bookingTypeId, startsAt: at(time) });
const lunch = { resourceId, startsAt: at("12:00"), endsAt: at("13:00") };
const conflict = { code: "SLOT_UNAVAILABLE" };
const invalid = { code: "VALIDATION_FAILED" };
const gap = { policy: { gapMinutes: 10 } };

async function fixture(capacity = 1) {
  let time = at("08:00");
  const clock = { now: () => new Date(time) };
  const adapter = memoryAdapter({ clock });
  const client = createBooking({ adapter, clock }).forTenant("clinic");
  async function add(id: string, seats: number) {
    await client.resources.create({ id, kind: "person", name: id, capacity: seats });
    await client.schedules.create({
      name: "Hours",
      resourceId: id,
      isDefault: true,
      timeZone: "UTC",
      rules: ([7, 1] as const).map((weekday) => ({ weekday, start: "09:00", end: "16:00" })),
    });
  }
  await add(resourceId, capacity);
  await client.bookingTypes.create({
    id: bookingTypeId,
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 1,
    assignments: [{ resourceId }],
  });
  return {
    client,
    staff: client.staff(),
    adapter,
    clock,
    add,
    setNow: (now: string) => {
      time = at(now);
    },
  };
}

it("keeps private reasons off ordinary reads and closures out of booking quotas", async () => {
  const { client, staff } = await fixture(4);
  await client.bookingTypes.update({ id: bookingTypeId, bookingLimits: { perDay: 1 } });
  const block = await staff.blocks.create({ ...lunch, reason: "Private" });
  const visible = (await client.blocks.list({ resourceId, range })).items;
  expect(visible).toEqual([{ ...lunch, id: block.id, cancelledAt: null }]);
  expect((await staff.blocks.list({ resourceId, range })).items).toEqual([block]);
  expect((await client.bookings.list()).items).toEqual([]);
  for (const seats of [1, 4]) {
    const input = { ...visit("12:30"), seats };
    expect(await client.availability.check(input)).toEqual({
      available: false,
      reason: "SLOT_UNAVAILABLE",
    });
    await expect(client.bookings.create(input)).rejects.toMatchObject(conflict);
    await expect(staff.bookings.create(input, { placement: "manual" })).rejects.toMatchObject(
      conflict,
    );
  }
  const before = await client.bookings.create({ ...visit("11:30"), seats: 4 });
  expect(before.endsAt).toBe(lunch.startsAt);
  await expect(
    staff.blocks.create({ ...lunch, startsAt: at("11:29"), endsAt: at("12:00") }),
  ).rejects.toMatchObject(conflict);
  const other = client.forTenant("other");
  expect((await other.blocks.list({ resourceId, range })).items).toEqual([]);
  await expect(other.staff().blocks.cancel({ id: block.id })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

it("paginates long and indefinite overlapping blocks, rejects cursor reuse and replays cancelled blocks", async () => {
  const { client, staff, setNow } = await fixture();
  const list = { resourceId, range, limit: 1 };
  const first = await staff.blocks.create({
    ...lunch,
    startsAt: "2096-01-01T00:00Z",
    endsAt: at("10:00"),
  });
  const request = { ...lunch, endsAt: null, idempotencyKey: "office", reason: "Closed" };
  const second = await staff.blocks.create(request);
  const page = await staff.blocks.list(list);
  expect(page.items).toEqual([first]);
  const after = { ...list, cursor: page.nextCursor! };
  expect(await staff.blocks.list(after)).toEqual({ items: [second], nextCursor: null });
  await expect(
    client.blocks.list({ ...after, range: { ...range, to: at("16:00") } }),
  ).rejects.toMatchObject(invalid);
  await expect(client.forTenant("elsewhere").blocks.list(after)).rejects.toMatchObject(invalid);
  const future = { from: "2150-01-01T00:00Z", to: "2150-01-02T00:00Z" };
  expect((await staff.blocks.list({ resourceId, range: future })).items).toEqual([second]);
  const hours = await client.availability.list({ bookingTypeId, range });
  expect(hours.slots[0]?.startsAt).toBe(at("10:00"));
  expect(hours.slots.at(-1)?.endsAt).toBe(lunch.startsAt);
  await expect(staff.blocks.create({ ...request, reason: "Other" })).rejects.toMatchObject({
    code: "IDEMPOTENCY_KEY_REUSED",
  });
  const cancelled = await staff.blocks.cancel({ id: second.id, idempotencyKey: "office" });
  expect(cancelled.cancelledAt).toBe(at("08:00"));
  setNow("08:01");
  expect(await staff.blocks.cancel({ id: second.id })).toEqual(cancelled);
  expect(await staff.blocks.create(request)).toEqual(cancelled);
  await expect(
    staff.blocks.cancel({ id: first.id, idempotencyKey: "office" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  expect((await client.availability.check(visit("12:00"))).available).toBe(true);
});

it("requires a real end or explicit null, whole minute gaps and a scheduled staff placement", async () => {
  const { staff, client } = await fixture();
  const badTenant = client.forTenant("tenant\ud800").staff();
  await expect(badTenant.blocks.list({ resourceId, range })).rejects.toMatchObject(invalid);
  await expect(badTenant.blocks.create(lunch)).rejects.toMatchObject(invalid);
  const { startsAt } = lunch;
  // @ts-expect-error Omission must never cause an indefinite closure.
  await expect(staff.blocks.create({ resourceId, startsAt })).rejects.toMatchObject(invalid);
  for (const endsAt of [at("11:59"), startsAt, "not-an-instant"]) {
    await expect(staff.blocks.create({ resourceId, startsAt, endsAt })).rejects.toMatchObject(
      invalid,
    );
  }
  for (const reason of ["", "private".repeat(1000), "private\u0000"]) {
    const refusal = staff.blocks.create({ ...lunch, reason });
    await expect(refusal).rejects.toMatchObject(invalid);
    await expect(refusal).rejects.toSatisfy((error) => !JSON.stringify(error).includes("private"));
  }
  for (const gapMinutes of [-1, 1.2, NaN, Infinity, 2147483648]) {
    await expect(
      staff.availability.list({ bookingTypeId, range }, { policy: { gapMinutes } }),
    ).rejects.toMatchObject(invalid);
  }
  for (const gapMinutes of [0, 10]) {
    const manual = { placement: "manual", policy: { gapMinutes } } as const;
    // @ts-expect-error Manual placement cannot supply even a zero gap.
    await expect(staff.bookings.create(visit("09:00"), manual)).rejects.toMatchObject(invalid);
    // @ts-expect-error The same applies to a manual check.
    await expect(staff.availability.check(visit("09:00"), manual)).rejects.toMatchObject(invalid);
  }
});

it("applies spacing once beyond both buffers, reads neighbours outside a narrow window and skips itself on moves", async () => {
  const { client, staff } = await fixture();
  await client.bookingTypes.update({ id: bookingTypeId, bufferAfterMinutes: 5 });
  await client.bookings.create(visit("09:30"));
  await client.bookingTypes.update({
    id: bookingTypeId,
    bufferAfterMinutes: 0,
    bufferBeforeMinutes: 3,
  });
  await client.bookings.create(visit("11:30"));
  const short = { from: at("10:17"), to: at("10:19") };
  expect(
    (await staff.availability.list({ bookingTypeId, range: short }, gap)).slots.map(
      (s) => s.startsAt,
    ),
  ).toEqual([at("10:18")]);
  for (const [time, available] of [
    ["10:17", false],
    ["10:18", true],
    ["10:47", true],
    ["10:48", false],
  ] as const) {
    expect((await staff.availability.check(visit(time), gap)).available).toBe(available);
    if (!available)
      await expect(staff.bookings.create(visit(time), gap)).rejects.toMatchObject(conflict);
  }
  const request = { ...visit("10:18"), idempotencyKey: "book" };
  const booking = await staff.bookings.create(request, gap);
  expect(booking.allocations[0]).toMatchObject({
    blockedStartsAt: at("10:15"),
    blockedEndsAt: at("10:48"),
  });
  expect(await staff.bookings.create(request, { policy: { gapMinutes: 60 } })).toEqual(booking);
  const preview = await staff.availability.listForReschedule(
    { bookingId: booking.id, range: short },
    gap,
  );
  expect(preview.slots.map((slot) => slot.startsAt)).toEqual([at("10:18")]);
  await expect(
    staff.bookings.reschedule({ id: booking.id, startsAt: at("10:17") }, gap),
  ).rejects.toMatchObject(conflict);
  expect(
    (await staff.bookings.reschedule({ id: booking.id, startsAt: at("10:19") }, gap)).startsAt,
  ).toBe(at("10:19"));
  expect((await client.availability.check(visit("10:52"))).available).toBe(true);
});

it("never adds a gap to closures but still checks candidate buffers in both directions", async () => {
  const { staff, client } = await fixture();
  await staff.blocks.create(lunch);
  await client.bookingTypes.update({
    id: bookingTypeId,
    bufferAfterMinutes: 5,
    bufferBeforeMinutes: 3,
  });
  for (const [time, expected] of [
    ["11:25", true],
    ["11:26", false],
    ["13:02", false],
    ["13:03", true],
  ] as const) {
    expect((await staff.availability.check(visit(time), gap)).available).toBe(expected);
    if (expected) await staff.bookings.create(visit(time), gap);
  }
});

it("distinguishes a hold's deadline from its status, and releases a rejected approval's time", async () => {
  const { client, staff, setNow } = await fixture();
  await client.bookings.hold({ ...visit("12:00"), ttlMinutes: 5 });
  await expect(staff.blocks.create(lunch)).rejects.toMatchObject(conflict);
  expect((await staff.availability.check(visit("12:39"), gap)).available).toBe(false);
  setNow("08:05");
  expect((await staff.availability.check(visit("12:39"), gap)).available).toBe(true);
  const closed = await staff.blocks.create(lunch);
  await staff.blocks.cancel({ id: closed.id });
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  const pending = await client.bookings.create(visit("12:00"));
  await expect(staff.blocks.create(lunch)).rejects.toMatchObject(conflict);
  await client.bookings.reject({ id: pending.id });
  await staff.blocks.create(lunch);
});

it("checks every collective and unpinned resource, while allowing an eligible pinned host", async () => {
  const { staff, client, add } = await fixture();
  await add("room", 2);
  const assignments: [AssignmentInput, ...AssignmentInput[]] = [
    { resourceId },
    { resourceId: "room" },
  ];
  await client.bookingTypes.update({ id: bookingTypeId, assignments });
  await staff.blocks.create({ ...lunch, resourceId: "room" });
  expect((await client.availability.check(visit("12:00"))).available).toBe(false);
  await expect(staff.availability.check(visit("12:00"), gap)).rejects.toMatchObject(invalid);
  await client.bookingTypes.create({
    name: "Pool",
    id: "pool",
    durationMinutes: 30,
    assignmentStrategy: "round-robin",
    assignments,
  });
  const request = { bookingTypeId: "pool", startsAt: lunch.startsAt };
  await expect(
    staff.availability.list({ bookingTypeId: "pool", range }, gap),
  ).rejects.toMatchObject(invalid);
  await expect(staff.bookings.create(request, gap)).rejects.toMatchObject(invalid);
  expect((await staff.availability.check({ ...request, resourceId }, gap)).available).toBe(true);
  expect((await staff.bookings.create(request)).allocations[0]?.resourceId).toBe(resourceId);
});

it("rolls back blocks, claims and all earlier series members if a later occurrence is blocked", async () => {
  const { staff, client } = await fixture();
  const next = {
    resourceId,
    startsAt: "2099-01-05T12:00:00Z",
    endsAt: null,
    idempotencyKey: "close",
  };
  const rollback = new Error("discard");
  await expect(
    client.transaction(async (tx) => {
      const block = await tx.staff().blocks.create(next);
      expect(
        (
          await tx
            .staff()
            .blocks.list({ resourceId, range: { from: next.startsAt, to: "2099-01-06T00:00Z" } })
        ).items,
      ).toEqual([block]);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
  const closure = await staff.blocks.create({ ...next, reason: "Closed" });
  const series = {
    ...visit("12:00"),
    recurrence: { frequency: "daily", count: 2, timeZone: "UTC" } as const,
  };
  await expect(client.bookings.createRecurring(series)).rejects.toMatchObject(conflict);
  expect((await client.bookings.list()).items).toEqual([]);
  await staff.blocks.cancel({ id: closure.id });
  expect((await client.bookings.createRecurring(series)).bookings).toHaveLength(2);
});

it("serializes simultaneous block and booking attempts and simultaneous gap checks", async () => {
  const { staff, client } = await fixture();
  const overlap = await Promise.allSettled([
    client.bookings.create(visit("12:00")),
    staff.blocks.create(lunch),
  ]);
  const near = await Promise.allSettled([
    staff.bookings.create(visit("09:00"), gap),
    staff.bookings.create(visit("09:39"), gap),
  ]);
  for (const outcomes of [overlap, near]) {
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes).toContainEqual(
      expect.objectContaining({ status: "rejected", reason: expect.objectContaining(conflict) }),
    );
  }
});

it("replays a concurrent winner even when the type now uses shared resources", async () => {
  const { adapter, clock, client, staff, add } = await fixture();
  await add("shared", 2);
  const request = { ...visit("09:00"), idempotencyKey: "twin" };
  const contender = createBooking({
    adapter,
    clock,
    hooks: {
      before: {
        "booking.create": async () => {
          await staff.bookings.create(request, gap);
          await client.bookingTypes.update({
            id: bookingTypeId,
            assignments: [{ resourceId: "shared" }],
          });
        },
      },
    },
  })
    .forTenant("clinic")
    .staff();
  const winner = await contender.bookings.create(request, gap);
  expect(winner.allocations[0]?.resourceId).toBe(resourceId);
  expect(await staff.bookings.create(request, gap)).toEqual(winner);
  await expect(staff.bookings.create(visit("11:00"), gap)).rejects.toMatchObject(invalid);
});

it("clips a legal gap to representable neighbours without overflowing the calendar", async () => {
  const { staff, client } = await fixture();
  const spacing = { policy: { gapMinutes: 2147483647 } };
  expect((await staff.availability.check(visit("09:00"), spacing)).available).toBe(true);
  await staff.bookings.create(visit("09:00"), spacing);
  expect((await staff.availability.list({ bookingTypeId, range }, spacing)).slots).toEqual([]);
  await expect(staff.bookings.create(visit("11:00"), spacing)).rejects.toMatchObject(conflict);
  expect((await client.availability.check(visit("11:00"))).available).toBe(true);
});

it("allows release and replay after archival without admitting a new closure", async () => {
  const { staff, client } = await fixture();
  const request = { ...lunch, idempotencyKey: "close" };
  const closure = await staff.blocks.create(request);
  await client.resources.archive({ id: resourceId });
  expect(await staff.blocks.create(request)).toEqual(closure);
  expect((await staff.blocks.cancel({ id: closure.id })).cancelledAt).toBe(at("08:00"));
  await expect(staff.blocks.create(lunch)).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("validates raw adapter closures and compares instants independently of their offsets", async () => {
  const { adapter, client } = await fixture();
  const block = { ...lunch, id: "raw", reason: null, cancelledAt: null };
  const create = { type: "block.create", tenantId: "clinic", idempotency: null } as const;
  const store = adapter.blocks!;
  await expect(
    store.write({ ...create, block: { ...block, endsAt: block.startsAt } }),
  ).rejects.toMatchObject({ code: "ADAPTER_ERROR" });
  await client.bookings.create(visit("12:00"));
  const offset = {
    ...block,
    startsAt: "2099-01-04T14:00:00+02:00",
    endsAt: "2099-01-04T15:00:00+02:00",
  };
  expect(await store.write({ ...create, block: offset })).toEqual({
    ok: false,
    reason: "conflict",
  });
  expect((await client.blocks.list({ resourceId, range })).items).toEqual([]);
});

it("rejects immutable fields on raw block moves without moving or claiming a key", async () => {
  const { adapter, staff } = await fixture();
  const original = await staff.blocks.create({ ...lunch, reason: "Lunch" });
  const move = { id: original.id, startsAt: at("12:30"), endsAt: null };
  const claim = { scope: "blocks.reschedule", key: "edit" };
  for (const extra of [{ resourceId: "other" }, { reason: null }, { cancelledAt: null }]) {
    await expect(
      adapter.blocks!.write({
        tenantId: "clinic",
        type: "block.reschedule",
        block: { ...move, ...extra },
        idempotency: { ...claim, requestHash: "a".repeat(64), expiresAt: at("12:00") },
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_ERROR", details: { reason: "command_invalid" } });
  }
  expect(await adapter.read.idempotency.find({ tenantId: "clinic", ...claim })).toBeNull();
  expect((await staff.blocks.list({ resourceId, range })).items).toEqual([original]);
});

it("normalizes adapter query offsets and requires explicit private-reason access", async () => {
  const { adapter, staff } = await fixture();
  await staff.blocks.create({ ...lunch, reason: "private" });
  const query = {
    tenantId: "clinic",
    resourceIds: [resourceId],
    range: { startsAt: "2099-01-04T14:00:00+02:00", endsAt: "2099-01-04T15:00:00+02:00" },
    limit: 1,
    includeReason: false,
  };
  const store = adapter.blocks!;
  expect((await store.read(query)).blocks).toMatchObject([{ ...lunch, reason: null }]);
  // @ts-expect-error Untrusted text must never be treated as permission to return a reason.
  await expect(store.read({ ...query, includeReason: "false" })).rejects.toMatchObject(invalid);
  await expect(store.read({ ...query, limit: -1 })).rejects.toMatchObject(invalid);
});

it("pages across resources and resizes a block atomically without losing its identity", async () => {
  const { client, staff, add } = await fixture();
  await add("second", 1);
  const a = await staff.blocks.create({ ...lunch, reason: "private" });
  await staff.blocks.create({ ...lunch, resourceId: "second" });
  const page = await client.blocks.list({ resourceIds: ["second", resourceId], range, limit: 1 });
  expect(page.nextCursor).toBeTruthy();
  const second = await client.blocks.list({
    resourceIds: [resourceId, "second"],
    range,
    cursor: page.nextCursor!,
  });
  expect(new Set([...page.items, ...second.items].map((r) => r.resourceId))).toEqual(
    new Set([resourceId, "second"]),
  );
  expect([...page.items, ...second.items].every((item) => !("reason" in item))).toBe(true);
  const sparse: string[] = [];
  sparse[1] = resourceId;
  const oversized = Array.from({ length: 101 }, () => resourceId);
  for (const resourceIds of [[], sparse, oversized]) {
    await expect(client.blocks.list({ resourceIds, range })).rejects.toMatchObject(invalid);
  }
  await expect(
    client.blocks.list({ resourceId, resourceIds: ["second"], range } as never),
  ).rejects.toMatchObject(invalid);
  expect((await staff.blocks.list({ resourceIds: [resourceId, resourceId], range })).items).toEqual(
    [a],
  );
  await expect(
    client
      .forTenant("other")
      .staff()
      .blocks.reschedule({ id: a.id, startsAt: at("13:00"), endsAt: null }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    client.blocks.list({ resourceId, range, cursor: page.nextCursor! }),
  ).rejects.toMatchObject(invalid);
  const move = { id: a.id, startsAt: at("12:30"), endsAt: null, idempotencyKey: "move" };
  await client.bookings.create(visit("14:00"));
  await expect(staff.blocks.reschedule(move)).rejects.toMatchObject(conflict);
  expect((await staff.blocks.list({ resourceId, range })).items).toEqual([a]);
  const resize = { ...move, endsAt: at("14:00") };
  const moved = await staff.blocks.reschedule(resize);
  expect(moved).toEqual({ ...a, startsAt: resize.startsAt, endsAt: resize.endsAt });
  expect(await staff.blocks.reschedule(resize)).toEqual(moved);
  await staff.blocks.cancel({ id: a.id });
  await expect(
    staff.blocks.reschedule({ ...resize, idempotencyKey: "again" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});
