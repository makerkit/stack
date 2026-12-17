import { expect, it } from "vite-plus/test";
import type { Clock } from "../src/index.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

// A stand-in for `fakeClock()` from `@makerkit/stack-kit/testing`. The global Date is never
// faked here: a memory adapter that reads the system clock sees 2026, not 2099.
function fixedClock(start: string): Clock & { set(instant: string): void } {
  let time = Date.parse(start);
  return {
    now: () => new Date(time),
    set(instant) {
      time = Date.parse(instant);
    },
  };
}

async function setup() {
  const clock = fixedClock("2099-01-02T08:55:00.000Z");
  const adapter = memoryAdapter({ clock });
  const client = createBooking({ adapter, clock }).forTenant("tenant");
  const room = await client.resources.create({ kind: "room", name: "Studio" });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [
      { date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] },
      { date: "2099-01-03", intervals: [{ start: "09:00", end: "12:00" }] },
    ],
  });
  const type = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: room.id }],
  });
  return { clock, adapter, client, bookingTypeId: type.id };
}

it("memory adapter ignored the injected clock: holds fall due by the fake clock alone", async () => {
  const { clock, client, bookingTypeId } = await setup();
  const hold = await client.bookings.hold({
    bookingTypeId,
    startsAt: "2099-01-02T10:00:00.000Z",
    ttlMinutes: 2,
  });
  expect(hold.holdExpiresAt).toBe("2099-01-02T08:57:00.000Z");

  expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 0 });

  clock.set("2099-01-02T08:58:00.000Z");
  expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 1 });
  await expect(client.bookings.get({ id: hold.id })).resolves.toMatchObject({ status: "expired" });
});

it("memory adapter ignored the injected clock: idempotency claims expire by the fake clock", async () => {
  const { clock, client, bookingTypeId } = await setup();
  const request = {
    bookingTypeId,
    startsAt: "2099-01-02T09:00:00.000Z",
    idempotencyKey: "visit",
  };
  const first = await client.bookings.create(request);

  await expect(
    client.bookings.create({ ...request, startsAt: "2099-01-02T10:00:00.000Z" }),
  ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });

  // Claims last 24 hours; the key is free again once the fake clock passes that.
  clock.set("2099-01-03T08:55:00.001Z");
  const reused = await client.bookings.create({
    ...request,
    startsAt: "2099-01-03T10:00:00.000Z",
  });
  expect(reused.id).not.toBe(first.id);
});

it("refuses a stale service snapshot and invalid storage time without retaining a key", async () => {
  const { adapter, clock, bookingTypeId } = await setup();
  const earlier = fixedClock("2099-01-02T08:55:00Z");
  const client = createBooking({ adapter, clock: earlier }).forTenant("tenant");
  const request = { bookingTypeId, startsAt: "2099-01-02T09:00:00Z", idempotencyKey: "start" };

  clock.set("invalid");
  await expect(client.bookings.create(request)).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { reason: "invalid_clock" },
  });
  clock.set("2099-01-02T09:00:00.001Z");
  await expect(client.bookings.create(request)).rejects.toMatchObject({
    code: "MIN_NOTICE_VIOLATION",
  });
  expect((await client.bookings.list()).items).toEqual([]);

  clock.set(request.startsAt);
  const booking = await client.bookings.create(request);
  await expect(client.bookings.cancel({ id: booking.id })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "booking_started" },
  });
  await expect(
    client.bookings.reschedule({ id: booking.id, startsAt: "2099-01-02T10:00:00Z" }),
  ).rejects.toMatchObject({ code: "INVALID_TRANSITION", details: { reason: "booking_started" } });
  expect(await client.bookings.get({ id: booking.id })).toEqual(booking);
});

it("reports the expired hold or approval when storage is already past the start", async () => {
  const { adapter, clock, bookingTypeId } = await setup();
  const client = createBooking({ adapter, clock: fixedClock("2099-01-02T08:55:00Z") }).forTenant(
    "tenant",
  );
  const request = { bookingTypeId, startsAt: "2099-01-02T09:00:00Z" };
  clock.set("2099-01-02T09:00:00.001Z");
  await expect(client.bookings.hold({ ...request, ttlMinutes: 1 })).rejects.toMatchObject({
    code: "INVALID_TRANSITION",
    details: { reason: "hold_expired" },
  });
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  const expired = { code: "INVALID_TRANSITION", details: { reason: "approval_expired" } };
  await expect(client.bookings.create(request)).rejects.toMatchObject(expired);
  await expect(
    client.bookings.createRecurring({
      ...request,
      recurrence: { frequency: "daily", count: 2, timeZone: "UTC" },
    }),
  ).rejects.toMatchObject(expired);
  expect((await client.bookings.list()).items).toEqual([]);
});
