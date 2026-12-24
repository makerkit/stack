import { readFileSync } from "node:fs";
import { BookingError, createBooking, isBookingError } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";
import { createTestBooking } from "@makerkit/booking-postgres/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { comparableCode, importedNames, rootReadmeExamples } from "./helpers/root-readme.ts";

// The root README spans memory, PostgreSQL and Drizzle, and only this package may
// import all three. Memory examples run here; database examples run against real
// PostgreSQL in test/integration/root-readme.test.ts.
const sources = [
  readFileSync(new URL("./root-readme.test.ts", import.meta.url), "utf8"),
  readFileSync(new URL("./integration/root-readme.test.ts", import.meta.url), "utf8"),
].join("\n");

async function runMemoryExamples() {
  // README: Quick start.
  const adapter = memoryAdapter();
  const booking = createBooking({ adapter });
  const clinic = booking.forTenant("clinic");

  // 1. Something people can book.
  const doctor = await clinic.resources.create({ kind: "person", name: "Dr. Rossi" });

  // 2. When it is available: weekdays 09:00–17:00, London time.
  const schedule = await clinic.schedules.create({
    resourceId: doctor.id,
    name: "Office hours",
    timeZone: "Europe/London",
    isDefault: true,
    rules: ([1, 2, 3, 4, 5] as const).map((weekday) => ({ weekday, start: "09:00", end: "17:00" })),
  });

  // 3. What people book: a 30-minute visit with 10 minutes to tidy up afterwards.
  const visit = await clinic.bookingTypes.create({
    name: "Consultation",
    durationMinutes: 30,
    bufferAfterMinutes: 10,
    minNoticeMinutes: 60,
    assignments: [{ resourceId: doctor.id }],
  });

  // 4. The open slots over the next seven days.
  const now = Date.now();
  const { slots } = await clinic.availability.list({
    bookingTypeId: visit.id,
    range: {
      from: new Date(now).toISOString(),
      to: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    },
  });

  // 5. Book the first one.
  const first = slots[0];
  if (!first) throw new Error("No open slots this week");

  const appointment = await clinic.bookings.create({
    bookingTypeId: visit.id,
    startsAt: first.startsAt,
    attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "Europe/Rome" }],
    idempotencyKey: "checkout-4821",
  });

  console.log(appointment.status, appointment.startsAt, appointment.endsAt);

  const afterBooking = await clinic.availability.list({
    bookingTypeId: visit.id,
    range: { from: first.startsAt, to: first.endsAt },
  });

  // README: Schedules and overrides.
  await clinic.schedules.setOverrides({
    id: schedule.id,
    overrides: [
      { date: "2026-12-25", intervals: [] },
      { date: "2026-12-24", intervals: [{ start: "09:00", end: "12:00" }] },
    ],
  });

  await clinic.schedules.removeOverrides({ id: schedule.id, dates: ["2026-12-25"] });
  const restored = await clinic.availability.list({
    bookingTypeId: visit.id,
    dates: { from: "2026-12-25", to: "2026-12-25", timeZone: "Europe/London" },
  });
  expect(restored.slots[0]?.startsAt).toBe("2026-12-25T09:00:00.000Z");

  // README: Availability by local date.
  await clinic.availability.list({
    bookingTypeId: visit.id,
    dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
  });

  const interviewerA = await clinic.resources.create({ kind: "person", name: "Alex" });
  const interviewerB = await clinic.resources.create({ kind: "person", name: "Blair" });
  for (const person of [interviewerA, interviewerB]) {
    await clinic.schedules.create({
      resourceId: person.id,
      name: "Interviews",
      timeZone: "UTC",
      isDefault: true,
      rules: [{ weekday: 1, start: "14:00", end: "17:00" }],
    });
  }

  // README: Schedule a panel interview.
  const panel = await clinic.bookingTypes.create({
    name: "Panel interview",
    durationMinutes: 45,
    assignments: [{ resourceId: interviewerA.id }, { resourceId: interviewerB.id }],
  });

  const { slots: panelSlots } = await clinic.availability.list({
    bookingTypeId: panel.id,
    dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
  });
  expect(panelSlots[0]?.resourceIds).toHaveLength(2);

  // README: Rotate bookings across available hosts.
  const intake = await clinic.bookingTypes.create({
    name: "Intake call",
    durationMinutes: 30,
    assignmentStrategy: "round-robin",
    assignments: [{ resourceId: interviewerA.id }, { resourceId: interviewerB.id }],
  });

  await clinic.bookings.create({
    bookingTypeId: intake.id,
    startsAt: "2026-11-23T15:00:00.000Z",
    idempotencyKey: "intake-4821",
  });
  const [intakeBooking] = (await clinic.bookings.list({ bookingTypeId: intake.id })).items;
  expect(intakeBooking?.allocations).toHaveLength(1);

  // README: Reserve seats in a shared resource.
  const studio = await clinic.resources.create({ kind: "room", name: "Studio", capacity: 12 });
  await clinic.schedules.create({
    resourceId: studio.id,
    name: "Class hours",
    timeZone: "UTC",
    isDefault: true,
    rules: [{ weekday: 1, start: "14:00", end: "17:00" }],
  });
  const classVisit = await clinic.bookingTypes.create({
    name: "Studio class",
    durationMinutes: 45,
    assignments: [{ resourceId: studio.id }],
  });
  await clinic.bookings.create({
    bookingTypeId: classVisit.id,
    startsAt: "2026-11-23T15:30:00.000Z",
    seats: 3,
  });
  const [classBooking] = (await clinic.bookings.list({ bookingTypeId: classVisit.id })).items;
  expect(classBooking?.allocations[0]?.seats).toBe(3);

  // README: Limit bookings per day or week.
  const followUp = await clinic.bookingTypes.create({
    name: "Follow-up",
    durationMinutes: 30,
    assignments: [{ resourceId: doctor.id }],
    bookingLimits: { perDay: 2, perWeek: 6 },
  });
  expect(followUp.bookingLimits).toEqual({ perDay: 2, perWeek: 6 });

  // README: Book a recurring series.
  const series = await clinic.bookings.createRecurring({
    bookingTypeId: followUp.id,
    startsAt: "2026-11-23T16:00:00.000Z",
    recurrence: { frequency: "weekly", count: 2, timeZone: "Europe/London" },
    idempotencyKey: "follow-up-series-4821",
  });
  expect(series.bookings.map(({ seriesIndex }) => seriesIndex)).toEqual([0, 1]);

  // README: Add booking policy and notifications.
  const withHooks = createBooking({
    adapter,
    hooks: {
      before: {
        "booking.create": (input) => {
          if (!input.attendees?.length) {
            throw new BookingError("VALIDATION_FAILED", "Add an attendee before booking");
          }
          return { metadata: { ...input.metadata, source: "clinic-portal" } };
        },
      },
      after: {
        "booking.created": async ({ id }, ctx) => {
          const saved = await ctx.bookings.get({ id });
          console.info("Booking committed", ctx.tenantId, saved.id, saved.status);
        },
      },
    },
  }).forTenant("clinic");

  const available = await withHooks.availability.list({
    bookingTypeId: visit.id,
    range: { from: first.endsAt, to: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString() },
  });
  const next = available.slots[0];
  if (!next) throw new Error("No other slots this week");

  const hookedAppointment = await withHooks.transaction((tx) =>
    tx.bookings.create({
      bookingTypeId: visit.id,
      startsAt: next.startsAt,
      attendees: [{ name: "Noah", email: "noah@example.com" }],
      idempotencyKey: "checkout-4823",
    }),
  );

  expect(hookedAppointment.metadata).toEqual({ source: "clinic-portal" });
  await expect(
    withHooks.bookings.create({ bookingTypeId: visit.id, startsAt: next.startsAt }),
  ).rejects.toThrow("Add an attendee before booking");

  // README: Errors. A second booking for the same slot under a new key loses.
  const request = {
    bookingTypeId: visit.id,
    startsAt: first.startsAt,
    attendees: [{ name: "Bob", email: "bob@example.com" }],
    idempotencyKey: "checkout-4822",
  };
  try {
    await clinic.bookings.create(request);
  } catch (error) {
    if (!isBookingError(error)) throw error;

    switch (error.code) {
      case "SLOT_UNAVAILABLE":
        // Someone else took it: reload the slots.
        break;
      case "VALIDATION_FAILED":
        // Bad input. error.details.reason and error.details.path say what and where.
        break;
      default:
        throw error;
    }
  }

  await expect(clinic.bookings.create(request)).rejects.toMatchObject({
    code: "SLOT_UNAVAILABLE",
  });
  const bookingsAfterConflict = await clinic.bookings.list({ bookingTypeId: visit.id });

  // README: Idempotency. The same request with the same key replays the booking.
  const replayed = await clinic.bookings.create({
    bookingTypeId: visit.id,
    startsAt: first.startsAt,
    attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "Europe/Rome" }],
    idempotencyKey: "checkout-4821",
  });

  // README: Optimistic concurrency.
  const laterSlot = slots.at(-1)!;
  const stale = clinic.bookings.reschedule(
    { id: appointment.id, startsAt: laterSlot.startsAt },
    { expectedVersion: appointment.version + 1 },
  );
  await expect(stale).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

  const moved = await clinic.bookings.reschedule(
    { id: appointment.id, startsAt: laterSlot.startsAt, idempotencyKey: "move-4821" },
    { expectedVersion: appointment.version },
  );

  await clinic.bookings.cancel(
    { id: moved.id, reason: "Patient request", idempotencyKey: "cancel-4821" },
    { expectedVersion: moved.version },
  );

  const history = await clinic.bookings.history({ id: appointment.id });

  // README: Book a walk-in and correct its time.
  const staff = clinic.staff();
  const arrivedAt = new Date().toISOString();
  const walkIn = await staff.bookings.create(
    { bookingTypeId: visit.id, startsAt: arrivedAt, idempotencyKey: "walk-in-51" },
    { placement: "manual", policy: { durationMinutes: 45 } },
  );

  const corrected = await staff.bookings.reschedule(
    { id: walkIn.id, startsAt: first.startsAt, idempotencyKey: "correct-51" },
    { allowStarted: true, expectedVersion: walkIn.version },
  );
  expect(corrected).toMatchObject({ id: walkIn.id, startsAt: first.startsAt, version: 2 });
  expect(Date.parse(corrected.endsAt) - Date.parse(corrected.startsAt)).toBe(45 * 60_000);
  await clinic.bookings.cancel({ id: corrected.id });

  // README: Move a booking to another crew or booking type.
  const crewAppointment = await clinic.bookings.create({
    bookingTypeId: visit.id,
    startsAt: first.startsAt,
  });
  const otherCrew = panel;
  const preview = await clinic.availability.listForReschedule({
    bookingId: crewAppointment.id,
    destinationBookingTypeId: otherCrew.id,
    dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
  });

  if (preview.slots[0]) {
    await clinic.bookings.reschedule(
      {
        id: crewAppointment.id,
        destinationBookingTypeId: otherCrew.id,
        startsAt: preview.slots[0].startsAt,
      },
      { expectedVersion: preview.bookingVersion },
    );
  }
  expect(await clinic.bookings.get({ id: crewAppointment.id })).toMatchObject({
    bookingTypeId: otherCrew.id,
    version: crewAppointment.version + 1,
  });

  // README: Reserve a slot temporarily.
  const abandoned = await clinic.bookings.hold({
    bookingTypeId: visit.id,
    startsAt: "2026-12-01T10:00:00.000Z",
    ttlMinutes: 15,
  });
  // The customer left checkout: free the slot now instead of at the deadline.
  await clinic.bookings.cancel({ id: abandoned.id, reason: "Checkout abandoned" });

  const hold = await clinic.bookings.hold({
    bookingTypeId: visit.id,
    startsAt: "2026-12-01T10:00:00.000Z",
    ttlMinutes: 15,
    idempotencyKey: "hold-4824",
  });
  // Payment went through before hold.holdExpiresAt: keep the slot.
  const paid = await clinic.bookings.confirm({ id: hold.id, idempotencyKey: "confirm-4824" });

  // Run on a schedule: records the expiry of holds whose deadline has passed.
  const { expired } = await clinic.maintenance.expireHolds();
  expect((await clinic.bookings.get({ id: abandoned.id })).status).toBe("cancelled");
  expect(hold.status).toBe("held");
  expect(paid).toMatchObject({ id: hold.id, status: "confirmed" });
  expect(expired).toBe(0);

  // README: Require approval.
  const consult = await clinic.bookingTypes.create({
    name: "Specialist consult",
    durationMinutes: 30,
    requiresConfirmation: true,
    assignments: [{ resourceId: doctor.id }],
  });

  const declinedRequest = await clinic.bookings.create({
    bookingTypeId: consult.id,
    startsAt: "2026-12-02T10:00:00.000Z",
  });
  const declined = await clinic.bookings.reject({
    id: declinedRequest.id,
    reason: "Outside the referral area",
  });

  // The rejection released the slot, so a new request can take it.
  const pendingRequest = await clinic.bookings.create({
    bookingTypeId: consult.id,
    startsAt: "2026-12-02T10:00:00.000Z",
  });
  const approved = await clinic.bookings.approve(
    { id: pendingRequest.id, idempotencyKey: "approve-4825" },
    { expectedVersion: pendingRequest.version },
  );
  expect(declinedRequest.status).toBe("pending");
  expect(declined.status).toBe("rejected");
  expect(pendingRequest.status).toBe("pending");
  expect(approved).toMatchObject({ id: pendingRequest.id, status: "confirmed" });

  // README: Transactions.
  const result = await clinic.transaction(async (tx) => {
    const room = await tx.resources.create({ kind: "room", name: "Room 2" });
    const hours = await tx.schedules.create({
      resourceId: room.id,
      name: "Room hours",
      timeZone: "Europe/London",
      isDefault: true,
      rules: [{ weekday: 1, start: "08:00", end: "20:00" }],
    });

    return { room, hours };
  });

  const committedRoom = await clinic.resources.get({ id: result.room.id });

  // README: Housekeeping.
  const accountId = "clinic";
  await booking.forTenant(accountId).maintenance.purgeExpiredIdempotencyKeys({});

  return {
    appointment,
    hookedAppointment,
    afterBooking,
    bookingsAfterConflict,
    replayed,
    moved,
    history,
    result,
    committedRoom,
  };
}

async function firstBookingInFiveCalls() {
  // README: First booking in 5 calls.
  const booking = await createTestBooking();
  const shop = booking.forTenant("bike-shop");

  const mechanic = await shop.resources.create({ kind: "person", name: "Sam" });
  await shop.schedules.create({
    resourceId: mechanic.id,
    name: "Workshop hours",
    timeZone: "Europe/Berlin",
    isDefault: true,
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });
  const tuneUp = await shop.bookingTypes.create({
    name: "Tune-up",
    durationMinutes: 60,
    assignments: [{ resourceId: mechanic.id }],
  });
  const { slots } = await shop.availability.list({
    bookingTypeId: tuneUp.id,
    range: { from: "2027-03-01T00:00:00Z", to: "2027-03-02T00:00:00Z" },
  });
  const appointment = await shop.bookings.create({
    bookingTypeId: tuneUp.id,
    startsAt: slots[0]!.startsAt,
  });

  await booking.close();

  return { slots, appointment };
}

async function createTestClients() {
  // README: Testing your app.
  const clock = fakeClock("2026-11-16T08:00:00Z");
  const booking = createBooking({ adapter: memoryAdapter({ clock }), clock });
  const onPglite = await createTestBooking({ clock });

  return { clock, booking, onPglite };
}

// The examples read the real clock. Pin it so dates hard-coded in the README
// (overrides, local-date ranges) stay in the future whenever this runs.
beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-11-17T04:00:00Z"), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("root README", () => {
  it("compiles every TypeScript example in a test", () => {
    const examples = rootReadmeExamples();
    expect(examples).toHaveLength(23);

    for (const example of examples) {
      expect(importedNames(sources)).toEqual(expect.arrayContaining(importedNames(example)));

      expect(comparableCode(sources)).toContain(comparableCode(example));
    }
  });

  it("runs the memory examples with the documented outcomes", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const outcome = await runMemoryExamples();

      expect(log).toHaveBeenCalledWith(
        "confirmed",
        outcome.appointment.startsAt,
        outcome.appointment.endsAt,
      );
      expect(info).toHaveBeenCalledWith(
        "Booking committed",
        "clinic",
        outcome.hookedAppointment.id,
        "confirmed",
      );
      expect(outcome.afterBooking.slots).toEqual([]);
      expect(outcome.bookingsAfterConflict.items).toHaveLength(2);
      expect(outcome.replayed.id).toBe(outcome.appointment.id);
      expect(outcome.moved.status).toBe("confirmed");
      expect(outcome.history.events.map((event) => event.type)).toEqual([
        "created",
        "rescheduled",
        "cancelled",
      ]);
      expect(outcome.committedRoom.defaultScheduleId).toBe(outcome.result.hours.id);
    } finally {
      log.mockRestore();
      info.mockRestore();
    }
  });

  it("makes the first booking in five calls on createTestBooking", async () => {
    const { slots, appointment } = await firstBookingInFiveCalls();

    expect(slots[0]).toMatchObject({
      startsAt: "2027-03-01T08:00:00.000Z",
      endsAt: "2027-03-01T09:00:00.000Z",
    });
    expect(appointment).toMatchObject({ status: "confirmed", tenantId: "bike-shop" });
  });

  it("builds memory and PGlite test clients on one fake clock", async () => {
    const { clock, booking, onPglite } = await createTestClients();

    try {
      for (const client of [booking.forTenant("test"), onPglite.forTenant("test")]) {
        const room = await client.resources.create({ kind: "room", name: "Room" });

        await client.schedules.create({
          resourceId: room.id,
          name: "Mondays",
          timeZone: "UTC",
          isDefault: true,
          rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
        });
        const type = await client.bookingTypes.create({
          name: "Visit",
          durationMinutes: 30,
          assignments: [{ resourceId: room.id }],
        });

        // A keyed booking only works when service and adapter time agree.
        const booked = await client.bookings.create({
          bookingTypeId: type.id,
          startsAt: "2026-11-23T09:00:00Z",
          idempotencyKey: "test-key",
        });

        expect(room.createdAt).toBe("2026-11-16T08:00:00.000Z");
        expect(booked.status).toBe("confirmed");

        const staff = client.staff();
        const historical = { placement: "manual", allowEnded: true } as const;
        const previous = await staff.bookings.create(
          { bookingTypeId: type.id, startsAt: "2026-11-15T07:00:00Z" },
          historical,
        );
        const corrected = await staff.bookings.reschedule(
          { id: previous.id, startsAt: "2026-11-15T06:30:00Z" },
          { ...historical, allowStarted: true, expectedVersion: previous.version },
        );
        expect(corrected).toMatchObject({ id: previous.id, endsAt: "2026-11-15T07:00:00.000Z" });
        expect(
          await staff.availability.check(
            { bookingTypeId: type.id, startsAt: corrected.startsAt },
            historical,
          ),
        ).toEqual({ available: false, reason: "SLOT_UNAVAILABLE" });

        const walkIn = await client
          .staff()
          .bookings.create(
            { bookingTypeId: type.id, startsAt: "2026-11-16T07:50:00Z" },
            { placement: "manual" },
          );
        const moved = await client.staff().bookings.reschedule(
          { id: walkIn.id, startsAt: "2026-11-17T18:00:00Z" },
          {
            allowStarted: true,
            policy: {
              durationMinutes: 45,
              schedule: { timeZone: "UTC", rules: [{ weekday: 2, start: "18:00", end: "19:00" }] },
            },
          },
        );
        expect(moved).toMatchObject({ id: walkIn.id, endsAt: "2026-11-17T18:45:00.000Z" });
      }

      clock.advance(60_000);
      const later = await booking.forTenant("test").resources.create({ kind: "room", name: "B" });
      expect(later.createdAt).toBe("2026-11-16T08:01:00.000Z");
    } finally {
      await onPglite.close();
    }
  });
});
