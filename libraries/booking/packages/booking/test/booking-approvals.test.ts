import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import type { BookingHooks } from "../src/hooks.ts";
import { memoryAdapter } from "../src/memory.ts";

const day = "2099-01-02";
const startsAt = `${day}T09:00:00Z`;
const later = `${day}T10:00:00Z`;
const now = "2099-01-01T00:00:00Z";
const request = { bookingTypeId: "visit", startsAt };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
});
afterEach(() => vi.useRealTimers());

async function setup(hooks?: BookingHooks) {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(now) },
    ...(hooks === undefined ? {} : { hooks }),
  }).forTenant("default");
  await client.resources.create({ id: "room", name: "Studio", kind: "room", capacity: 2 });
  await client.schedules.create({
    name: "Office hours",
    resourceId: "room",
    isDefault: true,
    timeZone: "UTC",
    rules: [],
    overrides: [day, "2099-01-03"].map((date) => ({
      date,
      intervals: [{ start: "09:00", end: "12:00" }],
    })),
  });
  await client.bookingTypes.create({
    id: request.bookingTypeId,
    name: "Visit",
    durationMinutes: 30,
    requiresConfirmation: true,
    assignments: [{ resourceId: "room" }],
  });
  return { client, adapter };
}

it("refuses new approval slots across reads and writes when the adapter lacks approvals", async () => {
  const { adapter } = await setup();
  const client = createBooking({
    adapter: { ...adapter, capabilities: { capacity: true, joinTransaction: true } },
    clock: { now: () => new Date(now) },
  }).forTenant("default");
  const unsupported = { details: { reason: "unsupported_approvals" } };
  await expect(
    client.availability.list({
      bookingTypeId: request.bookingTypeId,
      range: { from: startsAt, to: later },
    }),
  ).rejects.toMatchObject(unsupported);
  await expect(client.availability.check(request)).rejects.toMatchObject(unsupported);
  await expect(client.bookings.create(request)).rejects.toMatchObject(unsupported);
});

it("requires time to approve new bookings even with zero notice and an earlier storage clock", async () => {
  const { adapter } = await setup();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(startsAt) },
  }).forTenant("default");
  const range = { from: startsAt, to: later };
  const { slots } = await client.availability.list({ bookingTypeId: request.bookingTypeId, range });
  expect(slots.map((slot) => slot.startsAt)).toEqual([`${day}T09:30:00.000Z`]);
  expect(await client.availability.check(request)).toEqual({
    available: false,
    reason: "MIN_NOTICE_VIOLATION",
  });
  const expired = { code: "MIN_NOTICE_VIOLATION", details: { reason: "min_notice" } };
  await expect(client.bookings.create(request)).rejects.toMatchObject(expired);
  await expect(
    client.bookings.createRecurring({
      ...request,
      recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
    }),
  ).rejects.toMatchObject(expired);
  expect((await client.bookings.list({})).items).toEqual([]);
});

it("keeps zero notice inclusive for confirmed moves and instant confirmation", async () => {
  const { client: initial, adapter } = await setup();
  const pending = await initial.bookings.create({ ...request, startsAt: later });
  await initial.bookings.approve({ id: pending.id });
  const client = createBooking({
    adapter,
    clock: { now: () => new Date(startsAt) },
  }).forTenant("default");
  const range = { from: startsAt, to: later };
  const preview = await client.availability.listForReschedule({ bookingId: pending.id, range });
  expect(preview.slots[0]?.startsAt).toBe(new Date(startsAt).toISOString());
  const moved = await client.bookings.reschedule({ id: pending.id, startsAt });
  expect(moved.startsAt).toBe(new Date(startsAt).toISOString());
  await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: false });
  await expect(client.bookings.create(request)).resolves.toMatchObject({ status: "confirmed" });
});

it("holds seats and daily quota while pending and preserves them on approval", async () => {
  const approved = vi.fn();
  const { client } = await setup({ after: { "booking.approved": approved } });
  const pending = await client.bookings.create({ ...request, seats: 2, idempotencyKey: "request" });
  expect(pending).toMatchObject({ status: "pending", approvalRequired: true, version: 1 });
  await expect(client.bookings.create(request)).rejects.toMatchObject({ code: "SLOT_UNAVAILABLE" });
  await client.bookingTypes.update({ id: request.bookingTypeId, bookingLimits: { perDay: 1 } });
  await expect(client.bookings.create({ ...request, startsAt: later })).rejects.toMatchObject({
    details: { reason: "booking_limit_reached" },
  });

  const input = { id: pending.id, idempotencyKey: "approve" };
  const booking = await client.bookings.approve(input, { expectedVersion: pending.version });
  expect(booking).toMatchObject({
    status: "confirmed",
    approvalRequired: true,
    allocations: pending.allocations,
    version: 2,
  });
  expect(await client.bookings.approve(input, { expectedVersion: pending.version })).toEqual(
    booking,
  );
  expect(await client.bookings.create({ ...request, seats: 2, idempotencyKey: "request" })).toEqual(
    booking,
  );
  expect(approved).toHaveBeenCalledTimes(1);
  const { events } = await client.bookings.history({ id: pending.id });
  expect(events[0]).toMatchObject({ type: "created", payload: { status: "pending" } });
  expect(events.map(({ type }) => type)).toEqual(["created", "approved"]);
});

it("rejects after the start while approval uses the storage clock", async () => {
  const { client } = await setup();
  const pending = await client.bookings.create(request);
  vi.setSystemTime(new Date(startsAt));
  await expect(client.bookings.approve({ id: pending.id })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "approval_expired" },
  });
  const rejected = await client.bookings.reject({ id: pending.id, reason: "Unavailable" });
  expect(rejected).toMatchObject({ status: "rejected", version: 2, cancellation: null });
  expect((await client.bookings.history({ id: pending.id })).events[1]).toMatchObject({
    type: "rejected",
    payload: { v: 1, reason: "Unavailable" },
  });
  await expect(client.bookings.approve({ id: pending.id })).rejects.toMatchObject({
    details: { reason: "approval_invalid_state" },
  });
  await expect(client.bookings.create({ ...request, seats: 2 })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "approval_expired" },
  });
  await expect(
    client.bookings.create({ ...request, startsAt: later, seats: 2 }),
  ).resolves.toMatchObject({
    status: "pending",
  });
});

it("rejects timed holds for approval types and preserves existing requests across policy edits", async () => {
  const { client } = await setup();
  await expect(client.bookings.hold({ ...request, ttlMinutes: 10 })).rejects.toMatchObject({
    details: { reason: "approval_hold_unsupported" },
  });
  const pending = await client.bookings.create(request);
  await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: false });
  await expect(client.bookings.create({ ...request, startsAt: later })).resolves.toMatchObject({
    status: "confirmed",
  });
  await expect(client.bookings.approve({ id: pending.id })).resolves.toMatchObject({
    status: "confirmed",
  });
});

it("requests approval instead of confirming when policy changes after the service read", async () => {
  const { client, adapter } = await setup();
  await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: false });
  const execute = adapter.execute.bind(adapter);
  vi.spyOn(adapter, "execute").mockImplementationOnce(async (command, options) => {
    await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: true });
    return execute(command, options);
  });

  const pending = await client.bookings.create({ ...request, idempotencyKey: "racing" });

  expect(pending).toMatchObject({ status: "pending", approvalRequired: true });
  expect((await client.bookings.list({})).items).toEqual([pending]);
  await expect(client.bookings.create({ ...request, idempotencyKey: "racing" })).resolves.toEqual(
    pending,
  );
});

it("creates independent pending series members and permits cancelling one", async () => {
  const { client } = await setup();
  const { bookings } = await client.bookings.createRecurring({
    ...request,
    recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
  });
  expect(bookings.map(({ status }) => status)).toEqual(["pending", "pending"]);
  await client.bookings.cancel({ id: bookings[0]!.id });
  await client.bookings.approve({ id: bookings[1]!.id });
  expect((await client.bookings.list({})).items.map(({ status }) => status)).toEqual([
    "cancelled",
    "confirmed",
  ]);
});

it("commits one decision when approval and rejection race at the same version", async () => {
  const { client } = await setup();
  const pending = await client.bookings.create(request);
  const decisions = await Promise.allSettled([
    client.bookings.approve({ id: pending.id }, { expectedVersion: 1 }),
    client.bookings.reject({ id: pending.id }, { expectedVersion: 1 }),
  ]);
  expect(decisions.filter((decision) => decision.status === "fulfilled")).toHaveLength(1);
  const loser = decisions.find((decision) => decision.status === "rejected");
  expect(loser?.reason).toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await client.bookings.history({ id: pending.id })).events).toHaveLength(2);
});

it("replays a hold created by a twin before the approval policy changed", async () => {
  const { client, adapter } = await setup();
  await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: false });
  const input = { ...request, ttlMinutes: 10, idempotencyKey: "existing-hold" };
  vi.spyOn(adapter.read.idempotency, "find").mockImplementationOnce(async () => {
    await client.bookings.hold(input);
    await client.bookingTypes.update({ id: request.bookingTypeId, requiresConfirmation: true });
    return null;
  });
  const held = await client.bookings.hold(input);
  expect(held).toMatchObject({ status: "held", holdExpiresAt: expect.any(String) });
  expect((await client.bookings.list({})).items).toEqual([held]);
  await expect(client.bookings.confirm({ id: held.id })).resolves.toMatchObject({
    status: "confirmed",
  });
});

it("assigns one round-robin host when pending and preserves the rotation on approval", async () => {
  const { client } = await setup();
  await client.resources.create({ id: "annex", name: "Annex", kind: "room" });
  const schedule = await client.schedules.create({
    name: "Shared hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: day, intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  await client.bookingTypes.update({
    id: request.bookingTypeId,
    assignmentStrategy: "round-robin",
    assignments: [
      { resourceId: "annex", scheduleId: schedule.id },
      { resourceId: "room", scheduleId: schedule.id },
    ],
  });
  const first = await client.bookings.create(request);
  const second = await client.bookings.create({ ...request, startsAt: later });
  expect(first).toMatchObject({ status: "pending", allocations: [{ resourceId: "annex" }] });
  expect(second).toMatchObject({ status: "pending", allocations: [{ resourceId: "room" }] });
  const approved = await client.bookings.approve({ id: first.id });
  expect(approved.allocations).toEqual(first.allocations);
  const next = await client.bookings.create({ ...request, startsAt: `${day}T11:00:00Z` });
  expect(next).toMatchObject({ status: "pending", allocations: [{ resourceId: "annex" }] });
});
