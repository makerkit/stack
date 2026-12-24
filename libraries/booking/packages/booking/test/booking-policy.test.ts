import { expect, it } from "vite-plus/test";
import type { BookingHooks } from "../src/index.ts";
import { createBooking } from "../src/index.ts";
import { memoryAdapter } from "../src/memory.ts";

const date = "2099-01-04";
const at = (time: string) => `${date}T${time}:00.000Z`;
const bookingTypeId = "visit";
const range = { from: at("09:00"), to: at("15:00") };
const visit = (time: string) => ({ bookingTypeId, startsAt: at(time) });
const manual = { placement: "manual" } as const;
const unavailable = { code: "SLOT_UNAVAILABLE" };
const outsideHours = { code: "OUTSIDE_AVAILABILITY" };
const invalid = { code: "VALIDATION_FAILED" };
const reused = { code: "IDEMPOTENCY_KEY_REUSED" };
const started = { code: "INVALID_TRANSITION", details: { reason: "booking_started" } };

function hours(start: string, end: string) {
  return { timeZone: "UTC", rules: [{ weekday: 7 as const, start, end }] };
}

async function setup(hooks: BookingHooks = {}, capacity = 1) {
  let now = at("08:00");
  const clock = { now: () => new Date(now) };
  const client = createBooking({ adapter: memoryAdapter({ clock }), clock, hooks }).forTenant(
    "org",
  );
  await client.resources.create({ id: "host", kind: "person", name: "Host", capacity });
  await client.schedules.create({
    name: "Hours",
    resourceId: "host",
    isDefault: true,
    ...hours("09:00", "12:00"),
  });
  await client.bookingTypes.create({
    id: bookingTypeId,
    name: "Visit",
    durationMinutes: 30,
    slotIntervalMinutes: 15,
    assignments: [{ resourceId: "host" }],
  });
  return {
    client,
    setNow: (time: string) => {
      now = at(time);
    },
  };
}

it("S1 replaces stored hours and duration consistently for listing, checking and writing", async () => {
  const { client } = await setup();
  const options = {
    policy: {
      durationMinutes: 45,
      schedule: {
        ...hours("09:00", "11:00"),
        overrides: [{ date, intervals: [{ start: "13:00", end: "14:00" }] }],
      },
    },
  };
  const { slots } = await client.availability.list({ bookingTypeId, range }, options);
  expect(slots).toEqual([
    { startsAt: at("13:00"), endsAt: at("13:45"), resourceIds: ["host"] },
    { startsAt: at("13:15"), endsAt: at("14:00"), resourceIds: ["host"] },
  ]);
  for (const time of ["09:00", "13:00", "13:15", "13:30"]) {
    const request = visit(time);
    const slot = slots.find(({ startsAt }) => startsAt === request.startsAt);
    expect((await client.availability.check(request, options)).available).toBe(Boolean(slot));
    if (!slot) {
      await expect(client.bookings.create(request, options)).rejects.toMatchObject(outsideHours);
      continue;
    }
    const rollback = new Error("discard trial");
    await expect(
      client.transaction(async (tx) => {
        const booked = await tx.bookings.create(request, options);
        expect(booked).toMatchObject({ startsAt: slot.startsAt, endsAt: slot.endsAt });
        expect((await tx.availability.check(request, options)).available).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }
  expect((await client.bookings.list()).items).toEqual([]);
  expect((await client.availability.check(visit("13:00"))).available).toBe(false);
  expect((await client.bookings.create(visit("09:00"))).endsAt).toBe(at("09:30"));
});

it("uses each assigned resource's hours and refuses partial or ambiguous replacements", async () => {
  const { client } = await setup();
  await client.resources.create({ id: "room", kind: "room", name: "Room" });
  await client.schedules.create({
    name: "Room hours",
    resourceId: "room",
    isDefault: true,
    ...hours("09:00", "12:00"),
  });
  await client.bookingTypes.update({
    id: bookingTypeId,
    assignments: [{ resourceId: "host" }, { resourceId: "room" }],
  });
  const host = hours("13:00", "14:00");
  const room = hours("13:30", "14:30");
  const options = { policy: { schedules: { host, room } } };
  const { slots } = await client.availability.list({ bookingTypeId, range }, options);
  expect(slots).toEqual([
    { startsAt: at("13:30"), endsAt: at("14:00"), resourceIds: ["host", "room"] },
  ]);
  for (const policy of [{ schedules: { host } }, { schedule: host, schedules: { host, room } }]) {
    await expect(
      client.availability.check(visit("13:30"), { policy } as never),
    ).rejects.toMatchObject(invalid);
    await expect(client.bookings.create(visit("13:30"), { policy } as never)).rejects.toMatchObject(
      invalid,
    );
  }
  expect((await client.bookings.create(visit("13:30"), options)).allocations).toHaveLength(2);
});

it("lifts only the source cutoff for started bookings and preserves identity and version checks", async () => {
  const { client, setNow } = await setup();
  const { id } = await client.bookings.create(visit("09:00"));
  const preview = { bookingId: id, range };
  const request = { id, startsAt: at("13:00"), idempotencyKey: "move" };
  setNow("09:00");
  await expect(client.availability.listForReschedule(preview)).rejects.toMatchObject(started);
  await expect(client.bookings.reschedule(request)).rejects.toMatchObject(started);
  await expect(client.bookings.cancel({ id })).rejects.toMatchObject(started);
  const untrusted = { id, allowStarted: true };
  await expect(client.bookings.cancel(untrusted)).rejects.toMatchObject(started);
  await expect(client.bookings.reschedule(request, { allowStarted: true })).rejects.toMatchObject(
    outsideHours,
  );
  const options = {
    allowStarted: true,
    policy: { durationMinutes: 45, schedule: hours("13:00", "13:45") },
  };
  const { slots, bookingVersion } = await client.availability.listForReschedule(preview, options);
  expect(slots).toEqual([{ startsAt: at("13:00"), endsAt: at("13:45"), resourceIds: ["host"] }]);
  const moved = await client.bookings.reschedule(request, {
    ...options,
    expectedVersion: bookingVersion,
  });
  expect(moved).toMatchObject({ id, version: 2, startsAt: at("13:00"), endsAt: at("13:45") });
  await expect(
    client.bookings.reschedule(request, {
      policy: options.policy,
      expectedVersion: bookingVersion,
    }),
  ).rejects.toMatchObject(reused);
  await expect(
    client.bookings.cancel({ id }, { allowStarted: true, expectedVersion: bookingVersion }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  setNow("13:10");
  const cancel = { id, idempotencyKey: "cancel" };
  await expect(client.bookings.cancel(cancel, { allowStarted: true })).resolves.toMatchObject({
    status: "cancelled",
  });
  await expect(client.bookings.cancel(cancel)).rejects.toMatchObject(reused);
  await expect(
    client.bookings.reschedule({ id, startsAt: at("14:00") }, { allowStarted: true, ...manual }),
  ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
});

it("rejects resizing on transfers in both preview and mutation", async () => {
  const { client } = await setup();
  await client.bookingTypes.create({
    id: "other",
    name: "Other",
    durationMinutes: 45,
    assignments: [{ resourceId: "host" }],
  });
  const { id } = await client.bookings.create(visit("09:00"));
  const destinationBookingTypeId = "other";
  const options = { policy: { durationMinutes: 45 } };
  await expect(
    client.availability.listForReschedule(
      { bookingId: id, range, destinationBookingTypeId },
      options,
    ),
  ).rejects.toMatchObject(invalid);
  await expect(
    client.bookings.reschedule({ id, startsAt: at("10:00"), destinationBookingTypeId }, options),
  ).rejects.toMatchObject(invalid);
  expect((await client.bookings.get({ id })).version).toBe(1);
});

it("admits a walk-in until its end and bypasses the notice, grid, hours and window on manual moves", async () => {
  const { client, setNow } = await setup();
  await client.bookingTypes.update({
    id: bookingTypeId,
    minNoticeMinutes: 60,
    bookingWindow: { kind: "rolling", days: 1 },
  });
  setNow("08:17");
  const walkIn = visit("07:48");
  expect((await client.availability.check(walkIn)).available).toBe(false);
  expect((await client.availability.check(visit("07:47"), manual)).available).toBe(false);
  await expect(client.bookings.create(visit("07:47"), manual)).rejects.toMatchObject({
    code: "MIN_NOTICE_VIOLATION",
  });
  expect((await client.availability.check(walkIn, manual)).available).toBe(true);
  const { id } = await client.bookings.create(walkIn, manual);
  const move = { id, startsAt: "2099-01-11T15:07:00.000Z" };
  await expect(client.bookings.reschedule(move, manual)).rejects.toMatchObject(started);
  const moved = await client.bookings.reschedule(move, { ...manual, allowStarted: true });
  expect(moved).toMatchObject({ startsAt: move.startsAt, endsAt: "2099-01-11T15:37:00.000Z" });
});

it("keeps capacity, buffers and daily limits on manual placements", async () => {
  const { client } = await setup({}, 2);
  await client.bookingTypes.update({
    id: bookingTypeId,
    bufferAfterMinutes: 15,
    bookingLimits: { perDay: 2 },
  });
  await client.bookings.create({ ...visit("13:00"), seats: 2 }, manual);
  for (const time of ["13:00", "13:30"]) {
    expect((await client.availability.check(visit(time), manual)).available).toBe(false);
    await expect(client.bookings.create(visit(time), manual)).rejects.toMatchObject(unavailable);
  }
  const second = await client.bookings.create(visit("13:45"), manual);
  await expect(
    client.bookings.reschedule({ id: second.id, startsAt: at("13:44") }, manual),
  ).rejects.toMatchObject(unavailable);
  expect((await client.availability.check(visit("15:00"), manual)).available).toBe(false);
  await expect(client.bookings.create(visit("15:00"), manual)).rejects.toMatchObject({
    details: { reason: "booking_limit_reached" },
  });
});

it("keeps the approval deadline and duration cap even when placing manually", async () => {
  const { client } = await setup();
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  expect((await client.availability.check(visit("08:00"), manual)).available).toBe(false);
  await expect(client.bookings.create(visit("08:00"), manual)).rejects.toMatchObject({
    code: "MIN_NOTICE_VIOLATION",
  });
  const tooLong = { ...manual, policy: { durationMinutes: 527_041 } };
  await expect(client.availability.check(visit("08:01"), tooLong)).rejects.toMatchObject(invalid);
  await expect(client.bookings.create(visit("08:01"), tooLong)).rejects.toMatchObject(invalid);
  await expect(client.bookings.create(visit("08:01"), manual)).resolves.toMatchObject({
    status: "pending",
  });
});

it("snapshots trusted options for before hooks and ignores scheduling data in the public request", async () => {
  const policy = { durationMinutes: 45, schedule: hours("13:00", "14:00") };
  const { client, setNow } = await setup({
    before: {
      "booking.create": (_, context) => {
        if (!context.policy) return;
        expect(context.policy.durationMinutes).toBe(45);
        expect(context.policy.schedule?.rules[0]?.start).toBe("13:00");
        context.policy.durationMinutes = 15;
        if (context.policy.schedule) context.policy.schedule.rules.length = 0;
        return { metadata: { staff: true } };
      },
      "booking.reschedule": (_, context) => {
        expect(context.placement).toBe("manual");
        expect(context.allowStarted).toBe(true);
      },
      "booking.cancel": (_, context) => {
        expect(context.allowStarted).toBe(true);
      },
    },
  });
  const untrusted = { ...visit("13:00"), policy, ...manual };
  await expect(client.bookings.create(untrusted)).rejects.toMatchObject(outsideHours);
  const pending = client.bookings.create(visit("13:00"), { policy });
  policy.durationMinutes = 10;
  policy.schedule.rules[0]!.start = "13:30";
  const booking = await pending;
  expect(booking).toMatchObject({ endsAt: at("13:45"), metadata: { staff: true } });
  setNow("13:01");
  const move = { id: booking.id, startsAt: at("13:07") };
  await client.bookings.reschedule(move, { ...manual, allowStarted: true });
  setNow("13:07");
  await client.bookings.cancel({ id: booking.id }, { allowStarted: true });
});

it("hashes manual placement and explicit duration, but replays after external hours change", async () => {
  const { client } = await setup();
  const request = { ...visit("13:00"), idempotencyKey: "create" };
  const policy = { schedule: hours("13:00", "14:00"), durationMinutes: 30 };
  const booking = await client.bookings.create(request, { policy });
  const changed = { ...policy, schedule: hours("09:00", "10:00") };
  expect(await client.bookings.create(request, { policy: changed })).toEqual(booking);
  await expect(
    client.bookings.create(request, { policy: { schedule: policy.schedule } }),
  ).rejects.toMatchObject(reused);
  await expect(
    client.bookings.create(request, { ...manual, policy: { durationMinutes: 30 } }),
  ).rejects.toMatchObject(reused);
});

it("rejects incompatible options, holds and recurring overrides before reserving capacity", async () => {
  const { client } = await setup();
  const options = { policy: { durationMinutes: 45 } };
  const request = visit("09:00");
  const recurrence = { frequency: "weekly", count: 2, timeZone: "UTC" } as const;
  const recurring = { ...request, recurrence };
  await expect(
    // @ts-expect-error Manual placement requires a specific start.
    client.availability.list({ bookingTypeId, range }, manual),
  ).rejects.toMatchObject(invalid);
  const conflicting = { ...manual, policy: { schedule: hours("09:00", "10:00") } };
  await expect(client.availability.check(request, conflicting as never)).rejects.toMatchObject(
    invalid,
  );
  // @ts-expect-error Replacement hours and manual placement are mutually exclusive.
  await expect(client.bookings.create(request, conflicting)).rejects.toMatchObject(invalid);
  await expect(
    // @ts-expect-error Holds always use the stored rules.
    client.bookings.hold({ ...request, ttlMinutes: 10 }, options),
  ).rejects.toMatchObject(invalid);
  await expect(client.bookings.createRecurring(recurring, options as never)).rejects.toMatchObject(
    invalid,
  );
  expect((await client.bookings.list()).items).toEqual([]);
  const series = await client.bookings.createRecurring(recurring);
  const { id } = series.bookings[0]!;
  await expect(
    client.availability.listForReschedule({ bookingId: id, range }, options),
  ).rejects.toMatchObject(invalid);
  await expect(
    client.bookings.reschedule({ id, startsAt: at("10:00") }, options),
  ).rejects.toMatchObject(invalid);
});

it("requires all round-robin candidates unless a caller or the existing booking pins one host", async () => {
  const { client } = await setup();
  await client.resources.create({ id: "other", name: "Other", kind: "person" });
  const shared = await client.schedules.create({ name: "Shared", ...hours("09:00", "12:00") });
  await client.bookingTypes.update({
    id: bookingTypeId,
    assignmentStrategy: "round-robin",
    assignments: [
      { resourceId: "host", scheduleId: shared.id },
      { resourceId: "other", scheduleId: shared.id },
    ],
  });
  const host = hours("13:00", "13:30");
  const other = hours("14:00", "14:30");
  const both = { policy: { schedules: { host, other } } };
  const hostOnly = { policy: { schedules: { host } } };
  const request = visit("13:00");
  await expect(client.availability.list({ bookingTypeId, range }, hostOnly)).rejects.toMatchObject(
    invalid,
  );
  await expect(client.bookings.create(request, hostOnly)).rejects.toMatchObject(invalid);
  const { slots } = await client.availability.list({ bookingTypeId, range }, both);
  expect(slots).toEqual([
    { startsAt: at("13:00"), endsAt: at("13:30"), resourceIds: ["host"] },
    { startsAt: at("14:00"), endsAt: at("14:30"), resourceIds: ["other"] },
  ]);

  const pinned = { ...request, resourceId: "host" };
  expect((await client.availability.check(pinned, hostOnly)).available).toBe(true);
  const { id } = await client.bookings.create(pinned, hostOnly);
  const preview = await client.availability.listForReschedule({ bookingId: id, range }, hostOnly);
  expect(preview.slots).toEqual([slots[0]]);
  const assigned = await client.bookings.create(visit("14:00"), both);
  expect(assigned.allocations.map(({ resourceId }) => resourceId)).toEqual(["other"]);
});

it("rejects malformed options instead of silently falling back to the public rules", async () => {
  const { client } = await setup();
  for (const options of [
    { placement: "force" },
    { policy: { ignoreAvailability: true } },
    { policy: { durationMinutes: 1.5 } },
    { policy: { schedule: { ...hours("09:00", "12:00"), timeZone: "invalid/zone" } } },
    { policy: { schedules: {} } },
  ]) {
    await expect(client.availability.check(visit("09:00"), options as never)).rejects.toMatchObject(
      invalid,
    );
    await expect(client.bookings.create(visit("09:00"), options as never)).rejects.toMatchObject(
      invalid,
    );
  }
  const { id } = await client.bookings.create(visit("09:00"));
  await expect(
    client.bookings.cancel({ id }, { allowStarted: "yes" } as never),
  ).rejects.toMatchObject(invalid);
  expect((await client.bookings.get({ id })).status).toBe("confirmed");
});
