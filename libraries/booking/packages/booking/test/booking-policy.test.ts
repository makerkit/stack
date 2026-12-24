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
    staff: client.staff(),
    setNow: (time: string) => {
      now = at(time);
    },
  };
}

it("S1 replaces stored hours and duration consistently for listing, checking and writing", async () => {
  const { client, staff } = await setup();
  const options = {
    policy: {
      durationMinutes: 45,
      schedule: {
        ...hours("09:00", "11:00"),
        overrides: [{ date, intervals: [{ start: "13:00", end: "14:00" }] }],
      },
    },
  };
  const { slots } = await staff.availability.list({ bookingTypeId, range }, options);
  expect(slots).toEqual([
    { startsAt: at("13:00"), endsAt: at("13:45"), resourceIds: ["host"] },
    { startsAt: at("13:15"), endsAt: at("14:00"), resourceIds: ["host"] },
  ]);
  for (const time of ["09:00", "13:00", "13:15", "13:30"]) {
    const request = visit(time);
    const slot = slots.find(({ startsAt }) => startsAt === request.startsAt);
    expect((await staff.availability.check(request, options)).available).toBe(Boolean(slot));
    if (!slot) {
      await expect(staff.bookings.create(request, options)).rejects.toMatchObject(outsideHours);
      continue;
    }
    const rollback = new Error("discard trial");
    await expect(
      client.transaction(async (tx) => {
        const booked = await tx.staff().bookings.create(request, options);
        expect(booked).toMatchObject({ startsAt: slot.startsAt, endsAt: slot.endsAt });
        expect((await tx.staff().availability.check(request, options)).available).toBe(false);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }
  expect((await staff.bookings.list()).items).toEqual([]);
  expect((await staff.availability.check(visit("13:00"))).available).toBe(false);
  expect((await staff.bookings.create(visit("09:00"))).endsAt).toBe(at("09:30"));
});

it("uses each assigned resource's hours and refuses partial or ambiguous replacements", async () => {
  const { client, staff } = await setup();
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
  const { slots } = await staff.availability.list({ bookingTypeId, range }, options);
  expect(slots).toEqual([
    { startsAt: at("13:30"), endsAt: at("14:00"), resourceIds: ["host", "room"] },
  ]);
  for (const policy of [{ schedules: { host } }, { schedule: host, schedules: { host, room } }]) {
    await expect(
      staff.availability.check(visit("13:30"), { policy } as never),
    ).rejects.toMatchObject(invalid);
    await expect(staff.bookings.create(visit("13:30"), { policy } as never)).rejects.toMatchObject(
      invalid,
    );
  }
  expect((await staff.bookings.create(visit("13:30"), options)).allocations).toHaveLength(2);
});

it("lifts only the source cutoff for started bookings and preserves identity and version checks", async () => {
  const { staff, setNow } = await setup();
  const { id } = await staff.bookings.create(visit("09:00"));
  const preview = { bookingId: id, range };
  const request = { id, startsAt: at("13:00"), idempotencyKey: "move" };
  setNow("09:00");
  await expect(staff.availability.listForReschedule(preview)).rejects.toMatchObject(started);
  await expect(staff.bookings.reschedule(request)).rejects.toMatchObject(started);
  await expect(staff.bookings.cancel({ id })).rejects.toMatchObject(started);
  const untrusted = { id, allowStarted: true };
  await expect(staff.bookings.cancel(untrusted)).rejects.toMatchObject(started);
  await expect(staff.bookings.reschedule(request, { allowStarted: true })).rejects.toMatchObject(
    outsideHours,
  );
  const options = {
    allowStarted: true,
    policy: { durationMinutes: 45, schedule: hours("13:00", "13:45") },
  };
  const { slots, bookingVersion } = await staff.availability.listForReschedule(preview, options);
  expect(slots).toEqual([{ startsAt: at("13:00"), endsAt: at("13:45"), resourceIds: ["host"] }]);
  const moved = await staff.bookings.reschedule(request, {
    ...options,
    expectedVersion: bookingVersion,
  });
  expect(moved).toMatchObject({ id, version: 2, startsAt: at("13:00"), endsAt: at("13:45") });
  await expect(
    staff.bookings.reschedule(request, {
      policy: options.policy,
      expectedVersion: bookingVersion,
    }),
  ).rejects.toMatchObject(reused);
  await expect(
    staff.bookings.cancel({ id }, { allowStarted: true, expectedVersion: bookingVersion }),
  ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  setNow("13:10");
  const cancel = { id, idempotencyKey: "cancel" };
  await expect(staff.bookings.cancel(cancel, { allowStarted: true })).resolves.toMatchObject({
    status: "cancelled",
  });
  await expect(staff.bookings.cancel(cancel)).rejects.toMatchObject(reused);
  await expect(
    staff.bookings.reschedule({ id, startsAt: at("14:00") }, { allowStarted: true, ...manual }),
  ).rejects.toMatchObject({ code: "INVALID_TRANSITION" });
});

it("rejects resizing on transfers in both preview and mutation", async () => {
  const { client, staff } = await setup();
  await client.bookingTypes.create({
    id: "other",
    name: "Other",
    durationMinutes: 45,
    assignments: [{ resourceId: "host" }],
  });
  const { id } = await staff.bookings.create(visit("09:00"));
  const destinationBookingTypeId = "other";
  const options = { policy: { durationMinutes: 45 } };
  await expect(
    staff.availability.listForReschedule(
      { bookingId: id, range, destinationBookingTypeId },
      options,
    ),
  ).rejects.toMatchObject(invalid);
  await expect(
    staff.bookings.reschedule({ id, startsAt: at("10:00"), destinationBookingTypeId }, options),
  ).rejects.toMatchObject(invalid);
  expect((await staff.bookings.get({ id })).version).toBe(1);
});

it("admits a walk-in until its end and bypasses the notice, grid, hours and window on manual moves", async () => {
  const { client, staff, setNow } = await setup();
  await client.bookingTypes.update({
    id: bookingTypeId,
    minNoticeMinutes: 60,
    bookingWindow: { kind: "rolling", days: 1 },
  });
  setNow("08:17");
  const walkIn = visit("07:48");
  expect((await staff.availability.check(walkIn)).available).toBe(false);
  expect((await staff.availability.check(visit("07:47"), manual)).available).toBe(false);
  await expect(staff.bookings.create(visit("07:47"), manual)).rejects.toMatchObject({
    code: "MIN_NOTICE_VIOLATION",
  });
  expect((await staff.availability.check(walkIn, manual)).available).toBe(true);
  const { id } = await staff.bookings.create(walkIn, manual);
  const move = { id, startsAt: "2099-01-11T15:07:00.000Z" };
  await expect(staff.bookings.reschedule(move, manual)).rejects.toMatchObject(started);
  const moved = await staff.bookings.reschedule(move, { ...manual, allowStarted: true });
  expect(moved).toMatchObject({ startsAt: move.startsAt, endsAt: "2099-01-11T15:37:00.000Z" });
});

it("keeps capacity, buffers and daily limits on manual placements", async () => {
  const { client, staff } = await setup({}, 2);
  await client.bookingTypes.update({
    id: bookingTypeId,
    bufferAfterMinutes: 15,
    bookingLimits: { perDay: 2 },
  });
  await staff.bookings.create({ ...visit("13:00"), seats: 2 }, manual);
  for (const time of ["13:00", "13:30"]) {
    expect((await staff.availability.check(visit(time), manual)).available).toBe(false);
    await expect(staff.bookings.create(visit(time), manual)).rejects.toMatchObject(unavailable);
  }
  const second = await staff.bookings.create(visit("13:45"), manual);
  await expect(
    staff.bookings.reschedule({ id: second.id, startsAt: at("13:44") }, manual),
  ).rejects.toMatchObject(unavailable);
  expect((await staff.availability.check(visit("15:00"), manual)).available).toBe(false);
  await expect(staff.bookings.create(visit("15:00"), manual)).rejects.toMatchObject({
    details: { reason: "booking_limit_reached" },
  });
});

it("keeps the approval deadline and duration cap even when placing manually", async () => {
  const { client, staff } = await setup();
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  expect((await staff.availability.check(visit("08:00"), manual)).available).toBe(false);
  await expect(staff.bookings.create(visit("08:00"), manual)).rejects.toMatchObject({
    code: "MIN_NOTICE_VIOLATION",
  });
  const tooLong = { ...manual, policy: { durationMinutes: 527_041 } };
  await expect(staff.availability.check(visit("08:01"), tooLong)).rejects.toMatchObject(invalid);
  await expect(staff.bookings.create(visit("08:01"), tooLong)).rejects.toMatchObject(invalid);
  await expect(staff.bookings.create(visit("08:01"), manual)).resolves.toMatchObject({
    status: "pending",
  });
});

it("snapshots trusted options for before hooks and ignores scheduling data in the public request", async () => {
  const policy = { durationMinutes: 45, schedule: hours("13:00", "14:00") };
  const { staff, setNow } = await setup({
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
  await expect(staff.bookings.create(untrusted)).rejects.toMatchObject(outsideHours);
  const pending = staff.bookings.create(visit("13:00"), { policy });
  policy.durationMinutes = 10;
  policy.schedule.rules[0]!.start = "13:30";
  const booking = await pending;
  expect(booking).toMatchObject({ endsAt: at("13:45"), metadata: { staff: true } });
  setNow("13:01");
  const move = { id: booking.id, startsAt: at("13:07") };
  await staff.bookings.reschedule(move, { ...manual, allowStarted: true });
  setNow("13:07");
  await staff.bookings.cancel({ id: booking.id }, { allowStarted: true });
});

it("hashes manual placement and explicit duration, but replays after external hours change", async () => {
  const { staff } = await setup();
  const request = { ...visit("13:00"), idempotencyKey: "create" };
  const policy = { schedule: hours("13:00", "14:00"), durationMinutes: 30 };
  const booking = await staff.bookings.create(request, { policy });
  const changed = { ...policy, schedule: hours("09:00", "10:00") };
  expect(await staff.bookings.create(request, { policy: changed })).toEqual(booking);
  await expect(
    staff.bookings.create(request, { policy: { schedule: policy.schedule } }),
  ).rejects.toMatchObject(reused);
  await expect(
    staff.bookings.create(request, { ...manual, policy: { durationMinutes: 30 } }),
  ).rejects.toMatchObject(reused);
});

it("rejects incompatible options, holds and recurring overrides before reserving capacity", async () => {
  const { staff } = await setup();
  const options = { policy: { durationMinutes: 45 } };
  const request = visit("09:00");
  const recurrence = { frequency: "weekly", count: 2, timeZone: "UTC" } as const;
  const recurring = { ...request, recurrence };
  await expect(
    // @ts-expect-error Manual placement requires a specific start.
    staff.availability.list({ bookingTypeId, range }, manual),
  ).rejects.toMatchObject(invalid);
  const conflicting = { ...manual, policy: { schedule: hours("09:00", "10:00") } };
  await expect(staff.availability.check(request, conflicting as never)).rejects.toMatchObject(
    invalid,
  );
  // @ts-expect-error Replacement hours and manual placement are mutually exclusive.
  await expect(staff.bookings.create(request, conflicting)).rejects.toMatchObject(invalid);
  await expect(
    // @ts-expect-error Holds always use the stored rules.
    staff.bookings.hold({ ...request, ttlMinutes: 10 }, options),
  ).rejects.toMatchObject(invalid);
  await expect(staff.bookings.createRecurring(recurring, options as never)).rejects.toMatchObject(
    invalid,
  );
  expect((await staff.bookings.list()).items).toEqual([]);
  const series = await staff.bookings.createRecurring(recurring);
  const { id } = series.bookings[0]!;
  await expect(
    staff.availability.listForReschedule({ bookingId: id, range }, options),
  ).rejects.toMatchObject(invalid);
  await expect(
    staff.bookings.reschedule({ id, startsAt: at("10:00") }, options),
  ).rejects.toMatchObject(invalid);
});

it("refuses series overrides on replay without rechecking mutable eligibility", async () => {
  const { staff, setNow } = await setup();
  const series = await staff.bookings.createRecurring({
    ...visit("09:00"),
    recurrence: { frequency: "weekly", count: 2, timeZone: "UTC" },
  });
  const { id, version } = series.bookings[0]!;
  const move = { id, startsAt: at("10:00"), idempotencyKey: "series-move" };
  const options = { expectedVersion: version };
  const moved = await staff.bookings.reschedule(move, options);
  setNow("11:00");
  await expect(staff.bookings.reschedule(move, options)).resolves.toEqual(moved);
  for (const extra of [
    { policy: { schedule: hours("09:00", "11:00") } },
    { placement: "scheduled" as const },
  ]) {
    await expect(staff.bookings.reschedule(move, { ...options, ...extra })).rejects.toMatchObject({
      ...invalid,
      details: { path: ["options", Object.keys(extra)[0]] },
    });
  }
  expect((await staff.bookings.history({ id })).events).toHaveLength(2);
});

async function setupPool() {
  const { client, staff } = await setup();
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
  return { client, staff };
}

it("requires all round-robin candidates unless a caller or the existing booking pins one host", async () => {
  const { staff } = await setupPool();
  const host = hours("13:00", "13:30");
  const other = hours("14:00", "14:30");
  const both = { policy: { schedules: { host, other } } };
  const hostOnly = { policy: { schedules: { host } } };
  const request = visit("13:00");
  await expect(staff.availability.list({ bookingTypeId, range }, hostOnly)).rejects.toMatchObject(
    invalid,
  );
  await expect(staff.bookings.create(request, hostOnly)).rejects.toMatchObject({
    ...invalid,
    details: { reason: "resource_mismatch", path: ["options", "policy", "schedules", "other"] },
  });
  const { slots } = await staff.availability.list({ bookingTypeId, range }, both);
  expect(slots).toEqual([
    { startsAt: at("13:00"), endsAt: at("13:30"), resourceIds: ["host"] },
    { startsAt: at("14:00"), endsAt: at("14:30"), resourceIds: ["other"] },
  ]);

  const pinned = { ...request, resourceId: "host" };
  expect((await staff.availability.check(pinned, hostOnly)).available).toBe(true);
  const { id } = await staff.bookings.create(pinned, hostOnly);
  const preview = await staff.availability.listForReschedule({ bookingId: id, range }, hostOnly);
  expect(preview.slots).toEqual([slots[0]]);
  const assigned = await staff.bookings.create(visit("14:00"), both);
  expect(assigned.allocations.map(({ resourceId }) => resourceId)).toEqual(["other"]);
});

it("rejects malformed options instead of silently falling back to the public rules", async () => {
  const { staff } = await setup();
  for (const options of [
    { placement: "force" },
    { policy: { ignoreAvailability: true } },
    { policy: { durationMinutes: 1.5 } },
    { policy: { schedule: { ...hours("09:00", "12:00"), timeZone: "invalid/zone" } } },
    { policy: { schedules: {} } },
  ]) {
    await expect(staff.availability.check(visit("09:00"), options as never)).rejects.toMatchObject(
      invalid,
    );
    await expect(staff.bookings.create(visit("09:00"), options as never)).rejects.toMatchObject(
      invalid,
    );
  }
  const { id } = await staff.bookings.create(visit("09:00"));
  await expect(
    staff.bookings.cancel({ id }, { allowStarted: "yes" } as never),
  ).rejects.toMatchObject(invalid);
  expect((await staff.bookings.get({ id })).status).toBe("confirmed");
});

it("keeps forwarded form fields inert on ordinary clients, including transaction clients", async () => {
  const { client, setNow } = await setup();
  const { id } = await client.bookings.create(visit("09:00"));
  setNow("09:05");
  const form = {
    id,
    expectedVersion: 1,
    allowStarted: true,
    placement: "manual",
    policy: { durationMinutes: 60 },
  };
  // @ts-expect-error Only the staff view accepts explicit scheduling options.
  await expect(client.bookings.cancel({ id }, { allowStarted: true })).rejects.toMatchObject(
    started,
  );
  await expect(
    // @ts-expect-error Manual admission is unavailable on ordinary clients.
    client.availability.check(visit("13:07"), { placement: "manual" }),
  ).resolves.toMatchObject({ available: false });
  const ordinaryOptions: { expectedVersion: number } = form;
  const move = { id, startsAt: at("13:07") };
  await expect(client.bookings.reschedule(move, ordinaryOptions)).rejects.toMatchObject(started);
  await expect(client.bookings.cancel({ id }, ordinaryOptions)).rejects.toMatchObject(started);
  const raw = { ...form, transaction: undefined } as never;
  await expect(
    client.availability.listForReschedule({ bookingId: id, range }, raw),
  ).rejects.toMatchObject(started);
  await expect(client.availability.check(visit("13:07"), raw)).resolves.toMatchObject({
    available: false,
  });
  await expect(client.bookings.create(visit("13:07"), raw)).rejects.toMatchObject(outsideHours);
  await client.transaction(async (tx) => {
    await expect(tx.bookings.reschedule(move, ordinaryOptions)).rejects.toMatchObject(started);
    const moved = await tx
      .staff()
      .bookings.reschedule(move, { allowStarted: true, placement: "manual" });
    expect(moved).toMatchObject({ id, startsAt: move.startsAt, endsAt: at("13:37") });
  });
  expect((await client.bookings.get({ id })).version).toBe(2);
});

it.each([
  [{ durationMinutes: 0 }, ["durationMinutes"]],
  [{ schedules: {} }, ["schedules"]],
  [{ schedule: { ...hours("09:00", "10:00"), timeZone: "bad/time" } }, ["schedule", "timeZone"]],
  [
    {
      schedules: {
        host: { ...hours("09:00", "10:00"), rules: [{ weekday: 9, start: "09:00", end: "10:00" }] },
      },
    },
    ["schedules", "host", "rules", 0, "weekday"],
  ],
  [
    {
      schedules: {
        host: {
          ...hours("09:00", "10:00"),
          overrides: [{ date, intervals: [{ start: "09:00", end: "24:01" }] }],
        },
      },
    },
    ["schedules", "host", "overrides", 0, "intervals", 0, "end"],
  ],
] as const)("reports the full option path for invalid policy %#", async (policy, path) => {
  const { staff } = await setup();
  await expect(staff.bookings.create(visit("10:00"), { policy } as never)).rejects.toMatchObject({
    code: "VALIDATION_FAILED",
    details: { path: ["options", "policy", ...path] },
  });
});

const ended = { ...manual, allowEnded: true } as const;

it("requires a named host at the effective end, even for a single eligible candidate", async () => {
  const { client, staff } = await setupPool();
  await client.resources.archive({ id: "other" });
  const input = visit("07:45");
  const options = { ...ended, policy: { durationMinutes: 15 } };
  const missing = { ...invalid, details: { path: ["resourceId"] } };
  await expect(staff.availability.check(input, options)).rejects.toMatchObject(missing);
  await expect(staff.bookings.create(input, options)).rejects.toMatchObject(missing);
  expect((await client.bookings.list()).items).toEqual([]);
  expect((await staff.availability.check(input, ended)).available).toBe(true);
});

it("only finished visits preserve rotation, including on retry and correction", async () => {
  const { client, staff } = await setupPool();
  const first = await staff.bookings.create(visit("07:31"), ended);
  expect(first.allocations[0]?.resourceId).toBe("host");
  const input = { ...visit("07:30"), resourceId: "other", idempotencyKey: "receipt" };
  const past = await staff.bookings.create(input, ended);
  expect(past.allocations[0]?.resourceId).toBe("other");
  await expect(staff.bookings.create(input, ended)).resolves.toEqual(past);
  const corrected = await staff.bookings.reschedule(
    { id: past.id, startsAt: at("07:15") },
    { ...ended, allowStarted: true },
  );
  expect(corrected.allocations[0]?.resourceId).toBe("other");
  const next = await staff.bookings.create(visit("09:00"), ended);
  expect(next.allocations[0]?.resourceId).toBe("other");
  const last = await client.bookings.create(visit("10:00"));
  expect(last.allocations[0]?.resourceId).toBe("host");
});

it("records an ended visit at its exclusive end, then corrects it without losing its history", async () => {
  const permissions: boolean[] = [];
  const { client, staff } = await setup({
    before: {
      "booking.create": (_, context) => ({
        metadata: { recordedLate: context.allowEnded === true },
      }),
      "booking.reschedule": (_, context) => {
        permissions.push(context.allowStarted === true && context.allowEnded === true);
      },
    },
  });
  const request = { ...visit("07:30"), idempotencyKey: "arrived" };
  const late = { code: "MIN_NOTICE_VIOLATION" };
  for (const options of [manual, { ...manual, allowEnded: false }]) {
    expect((await staff.availability.check(request, options)).available).toBe(false);
    await expect(staff.bookings.create(request, options)).rejects.toMatchObject(late);
  }
  await expect(client.bookings.create(request, ended as never)).rejects.toMatchObject(late);
  expect((await staff.availability.check(request, ended)).available).toBe(true);
  const booking = await staff.bookings.create(request, ended);
  expect(booking).toMatchObject({
    status: "confirmed",
    endsAt: at("08:00"),
    createdAt: at("08:00"),
    metadata: { recordedLate: true },
  });
  expect(await staff.bookings.create(request, ended)).toEqual(booking);
  await expect(staff.bookings.create(request, manual)).rejects.toMatchObject(reused);

  const move = { id: booking.id, startsAt: at("07:15"), idempotencyKey: "corrected" };
  // @ts-expect-error A historical move requires explicit permission to edit a started booking.
  await expect(staff.bookings.reschedule(move, ended)).rejects.toMatchObject(invalid);
  const options = { ...manual, expectedVersion: booking.version, allowStarted: true } as const;
  await expect(staff.bookings.reschedule(move, options)).rejects.toMatchObject(late);
  const correction = { ...options, allowEnded: true };
  const moved = await staff.bookings.reschedule(move, correction);
  expect(permissions).toEqual([false, true]);
  expect(moved).toMatchObject({
    id: booking.id,
    startsAt: move.startsAt,
    endsAt: at("07:45"),
    version: 2,
  });
  expect(await staff.bookings.reschedule(move, correction)).toEqual(moved);
  await expect(staff.bookings.reschedule(move, options)).rejects.toMatchObject(reused);
  const { events } = await client.bookings.history({ id: booking.id });
  expect(events.map(({ type }) => type)).toEqual(["created", "rescheduled"]);
});

it("counts historical visits on the booked date and respects seats, buffers and quotas", async () => {
  const { client, staff } = await setup({}, 2);
  await client.bookingTypes.update({
    id: bookingTypeId,
    bufferAfterMinutes: 15,
    bookingLimits: { perDay: 2 },
  });
  const past = (time: string) => ({ bookingTypeId, startsAt: "2099-01-03T" + time + ":00Z" });
  await staff.bookings.create({ ...past("10:00"), seats: 2 }, ended);
  for (const time of ["10:00", "10:44"]) {
    expect((await staff.availability.check(past(time), ended)).available).toBe(false);
    await expect(staff.bookings.create(past(time), ended)).rejects.toMatchObject(unavailable);
  }
  const second = await staff.bookings.create(past("10:45"), ended);
  expect((await staff.availability.check(past("12:00"), ended)).available).toBe(false);
  await expect(staff.bookings.create(past("12:00"), ended)).rejects.toMatchObject({
    details: { reason: "booking_limit_reached" },
  });
  await expect(
    staff.bookings.reschedule(
      { id: second.id, startsAt: past("10:44").startsAt },
      { ...ended, allowStarted: true },
    ),
  ).rejects.toMatchObject(unavailable);
  await staff.bookings.reschedule(
    { id: second.id, startsAt: at("06:00") },
    { ...ended, allowStarted: true },
  );
  expect((await staff.availability.check(past("12:00"), ended)).available).toBe(true);
});

it("keeps approval deadlines and the duration cap when recording past appointments", async () => {
  const { client, staff } = await setup();
  const request = visit("07:00");
  await expect(
    staff.bookings.create(request, { ...ended, policy: { durationMinutes: 527_041 } }),
  ).rejects.toMatchObject(invalid);
  await client.bookingTypes.update({ id: bookingTypeId, requiresConfirmation: true });
  for (const time of ["07:00", "08:00"]) {
    expect((await staff.availability.check(visit(time), ended)).available).toBe(false);
    await expect(staff.bookings.create(visit(time), ended)).rejects.toMatchObject({
      code: "MIN_NOTICE_VIOLATION",
    });
  }
  expect((await client.bookings.list()).items).toEqual([]);
});

it("refuses allowEnded on scheduled calls and unsupported staff operations", async () => {
  const { staff } = await setup();
  const request = visit("09:00");
  await expect(
    // @ts-expect-error The override only exists for manual placement.
    staff.bookings.create(request, { allowEnded: true }),
  ).rejects.toMatchObject({ ...invalid, details: { path: ["options", "allowEnded"] } });
  for (const options of [
    { placement: "scheduled", allowEnded: true },
    { ...manual, allowEnded: "yes" },
  ]) {
    await expect(staff.availability.check(request, options as never)).rejects.toMatchObject(
      invalid,
    );
  }
  const extra = { allowEnded: true } as never;
  await expect(staff.availability.list({ bookingTypeId, range }, extra)).rejects.toMatchObject(
    invalid,
  );
  await expect(staff.bookings.hold({ ...request, ttlMinutes: 10 }, extra)).rejects.toMatchObject(
    invalid,
  );
  const { id } = await staff.bookings.create(request);
  await expect(staff.bookings.cancel({ id }, extra)).rejects.toMatchObject(invalid);
});
