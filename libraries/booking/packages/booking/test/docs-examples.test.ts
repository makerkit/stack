import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createBooking, isBookingError } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const source = readFileSync(new URL("./docs-examples.test.ts", import.meta.url), "utf8");

function normalizeWhitespace(value: string): string {
  return value.replace(/,(\s*[)}\]])/g, "$1").replace(/\s+/g, "");
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("keeps every README TypeScript example in this compiled test", () => {
  const examples = [...readme.matchAll(/```ts\n([\s\S]*?)\n```/g)];
  expect(examples).toHaveLength(15);

  for (const example of examples) {
    const snippet = example[1]!;
    const imports = [...snippet.matchAll(/^import .+;$/gm)];

    for (const statement of imports) {
      expect(source).toContain(statement[0]);
    }

    const body = snippet.replace(/^import .+;$/gm, "");
    expect(normalizeWhitespace(source)).toContain(normalizeWhitespace(body));
  }
});

it("runs every README example against memory with aligned service and adapter clocks", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});

  function addUtcDays(date: Date, days: number): Date {
    const result = new Date(date);
    result.setUTCDate(result.getUTCDate() + days);

    return result;
  }

  const exampleNow = new Date();
  exampleNow.setUTCMilliseconds(0);

  const daysUntilMonday = (8 - exampleNow.getUTCDay()) % 7 || 7;
  const nextMonday = addUtcDays(exampleNow, daysUntilMonday);
  nextMonday.setUTCHours(0, 0, 0, 0);

  const visitDate = nextMonday.toISOString().slice(0, 10);
  const followingDay = addUtcDays(nextMonday, 1);
  const closedDate = addUtcDays(nextMonday, 7);
  const purgeBefore = addUtcDays(exampleNow, 1);

  const clock = { now: () => new Date(exampleNow) };
  const adapter = memoryAdapter({ lockTimeoutMs: 5_000, clock });
  const booking = createBooking({ adapter, clock, limits: { maxRangeDays: 62 } });
  const tenant = booking.forTenant("clinic");

  const resource = await tenant.resources.create({ kind: "room", name: "Consultation room" });
  await tenant.resources.update({ id: resource.id, metadata: { floor: 1 } });
  await tenant.resources.get({ id: resource.id });
  const resources = await tenant.resources.list({ kind: "room", limit: 10 });

  const closures = tenant.staff().blocks;
  const lunch = await closures.create({
    resourceId: resource.id,
    startsAt: visitDate + "T12:00:00Z",
    endsAt: visitDate + "T13:00:00Z",
    reason: "Lunch",
    idempotencyKey: "lunch/" + visitDate,
  });
  const timeOff = await tenant.blocks.list({
    resourceId: resource.id,
    range: { from: nextMonday, to: followingDay },
  });
  await closures.reschedule({
    id: lunch.id,
    startsAt: visitDate + "T12:30:00Z",
    endsAt: visitDate + "T13:30:00Z",
  });
  await closures.cancel({ id: lunch.id });
  expect(timeOff.items).toHaveLength(1);
  expect(timeOff.items[0]).not.toHaveProperty("reason");

  const schedule = await tenant.schedules.create({
    resourceId: resource.id,
    name: "Monday hours",
    timeZone: "UTC",
    isDefault: true,
    rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
  });
  await tenant.schedules.update({ id: schedule.id, name: "Clinic hours" });
  await tenant.schedules.setOverrides({
    id: schedule.id,
    overrides: [{ date: closedDate.toISOString().slice(0, 10), intervals: [] }],
  });
  await tenant.schedules.get({ id: schedule.id });
  await tenant.schedules.list({ resourceId: resource.id });
  const shared = await tenant.schedules.create({ name: "Unused", timeZone: "UTC", rules: [] });
  await tenant.schedules.delete({ id: shared.id });

  const bookingType = await tenant.bookingTypes.create({
    name: "Consultation",
    durationMinutes: 30,
    bufferAfterMinutes: 10,
    assignments: [{ resourceId: resource.id }],
  });
  await tenant.bookingTypes.update({ id: bookingType.id, slug: "consultation" });
  await tenant.bookingTypes.get({ id: bookingType.id });
  await tenant.bookingTypes.list({ limit: 10 });

  const { slots } = await tenant.availability.list({
    bookingTypeId: bookingType.id,
    dates: { from: visitDate, to: visitDate, timeZone: "UTC" },
  });
  const first = slots[0];
  if (!first) throw new Error("Expected an available slot");
  const checked = await tenant.availability.check({
    bookingTypeId: bookingType.id,
    startsAt: first.startsAt,
  });
  const instantSlots = await tenant.availability.list({
    bookingTypeId: bookingType.id,
    range: { from: nextMonday.toISOString(), to: followingDay.toISOString() },
  });

  const draftSlots = await tenant.staff().availability.list(
    {
      bookingTypeId: bookingType.id,
      dates: { from: visitDate, to: visitDate, timeZone: "UTC" },
      includeRemainingSeats: true,
    },
    {
      externalBusy: {
        [resource.id]: [{ startsAt: visitDate + "T11:00:00Z", endsAt: visitDate + "T11:30:00Z" }],
      },
      policy: {
        schedule: { timeZone: "UTC", rules: [{ weekday: 1, start: "09:00", end: "16:00" }] },
      },
      draft: {
        durationMinutes: 45,
        slotIntervalMinutes: 15,
        bufferAfterMinutes: 10,
        bookingLimits: null,
      },
    },
  );
  expect(draftSlots.slots[0]).toMatchObject({
    remainingSeats: 1,
    endsAt: visitDate + "T09:45:00.000Z",
  });
  expect(draftSlots.slots.some((slot) => slot.startsAt === visitDate + "T11:00:00.000Z")).toBe(
    false,
  );
  expect(draftSlots.slots.some((slot) => slot.startsAt === visitDate + "T11:30:00.000Z")).toBe(
    true,
  );
  const staff = tenant.staff();
  const evening = {
    policy: {
      durationMinutes: 45,
      gapMinutes: 10,
      schedule: {
        timeZone: "UTC",
        rules: [],
        overrides: [{ date: visitDate, intervals: [{ start: "18:00", end: "20:00" }] }],
      },
    },
  };
  const { slots: eveningSlots } = await staff.availability.list(
    { bookingTypeId: bookingType.id, dates: { from: visitDate, to: visitDate, timeZone: "UTC" } },
    evening,
  );
  const selected = eveningSlots[0];
  if (!selected) throw new Error("No evening slots available");
  const consultation = { bookingTypeId: bookingType.id, startsAt: selected.startsAt };
  const check = await staff.availability.check(consultation, evening);
  if (!check.available) throw new Error("Refresh the evening slots");
  const eveningVisit = await staff.bookings.create(
    { ...consultation, idempotencyKey: "evening-visit-17" },
    evening,
  );

  expect(eveningVisit.startsAt).toBe(visitDate + "T18:00:00.000Z");
  expect(eveningVisit.endsAt).toBe(visitDate + "T18:45:00.000Z");
  expect(
    (
      await tenant.availability.list({
        bookingTypeId: bookingType.id,
        dates: { from: visitDate, to: visitDate, timeZone: "UTC" },
      })
    ).slots,
  ).toEqual(slots);

  const reception = tenant.staff();
  const yesterday = addUtcDays(exampleNow, -1);
  const arrival = { bookingTypeId: bookingType.id, startsAt: yesterday.toISOString() };
  const historical = { placement: "manual", allowEnded: true } as const;
  // Preview only on the first attempt. Retry the write directly if its response is lost.
  const { available } = await reception.availability.check(arrival, historical);
  if (!available) throw new Error("Check the recorded time");
  const recorded = await reception.bookings.create(
    { ...arrival, idempotencyKey: "walk-in-18" },
    historical,
  );

  const actualStart = new Date(yesterday.getTime() - 15 * 60_000).toISOString();
  const corrected = await reception.bookings.reschedule(
    { id: recorded.id, startsAt: actualStart, idempotencyKey: "correct-18" },
    { ...historical, allowStarted: true, expectedVersion: recorded.version },
  );

  expect(corrected).toMatchObject({ id: recorded.id, startsAt: actualStart, version: 2 });
  expect(corrected.createdAt).toBe(exampleNow.toISOString());

  const request = {
    bookingTypeId: bookingType.id,
    startsAt: first.startsAt,
    attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "UTC" }],
    metadata: { visit: "initial" },
    idempotencyKey: "visit-123",
  };
  const created = await tenant.bookings.create(request);
  const preview = await tenant.availability.listForReschedule({
    bookingId: created.id,
    dates: { from: visitDate, to: visitDate, timeZone: "Europe/London" },
  });
  const destination = preview.slots.find((slot) => slot.startsAt !== created.startsAt);
  if (!destination) throw new Error("No alternative slots");
  const moved = await tenant.bookings.reschedule(
    { id: created.id, startsAt: destination.startsAt, idempotencyKey: "move-123" },
    { expectedVersion: preview.bookingVersion },
  );
  const cancelled = await tenant.bookings.cancel(
    { id: moved.id, reason: "Client request", idempotencyKey: "cancel-123" },
    { expectedVersion: moved.version },
  );
  const replayed = await tenant.bookings.create(request);
  await tenant.bookings.get({ id: created.id });
  const page = await tenant.bookings.list({ bookingTypeId: bookingType.id, limit: 10 });
  const history = await tenant.bookings.history({ id: created.id });

  const abandoned = await tenant.bookings.hold({
    bookingTypeId: bookingType.id,
    startsAt: first.startsAt,
    ttlMinutes: 15,
  });
  // The customer left checkout: free the slot now instead of at the deadline.
  await tenant.bookings.cancel({ id: abandoned.id, reason: "Checkout abandoned" });

  const hold = await tenant.bookings.hold({
    bookingTypeId: bookingType.id,
    startsAt: first.startsAt,
    ttlMinutes: 15,
    idempotencyKey: "hold-124",
  });
  const paid = await tenant.bookings.confirm({ id: hold.id, idempotencyKey: "confirm-124" });

  // Run on a schedule: records the expiry of holds whose deadline has passed.
  const { expired } = await tenant.maintenance.expireHolds({ limit: 50 });

  const reviewedType = await tenant.bookingTypes.create({
    name: "Specialist consult",
    durationMinutes: 30,
    requiresConfirmation: true,
    assignments: [{ resourceId: resource.id }],
  });
  const lastSlot = slots.at(-1);
  if (!lastSlot) throw new Error("Expected an available slot");

  const declinedRequest = await tenant.bookings.create({
    bookingTypeId: reviewedType.id,
    startsAt: lastSlot.startsAt,
  });
  const declined = await tenant.bookings.reject({
    id: declinedRequest.id,
    reason: "Outside the referral area",
  });

  // The rejection released the slot, so a new request can take it.
  const pendingRequest = await tenant.bookings.create({
    bookingTypeId: reviewedType.id,
    startsAt: lastSlot.startsAt,
  });
  const approved = await tenant.bookings.approve(
    { id: pendingRequest.id, idempotencyKey: "approve-125" },
    { expectedVersion: pendingRequest.version },
  );

  const composed = await tenant.transaction(async (client) => {
    const room = await client.resources.create({ kind: "room", name: "Second room" });
    return client.resources.get({ id: room.id });
  });
  if (!adapter.transaction) throw new Error("Adapter must support composition");
  const joined = await adapter.transaction(async (transaction) => {
    const room = await tenant.resources.create(
      { kind: "room", name: "Third room" },
      { transaction },
    );
    return tenant.transaction(async (client) => client.resources.get({ id: room.id }), {
      transaction,
    });
  });

  const purged = await tenant.maintenance.purgeExpiredIdempotencyKeys({
    before: purgeBefore.toISOString(),
  });
  await tenant.bookingTypes.archive({ id: bookingType.id });
  await tenant.resources.archive({ id: resource.id });

  let failureCode: string | undefined;
  try {
    await tenant.resources.get({ id: "missing" });
  } catch (error) {
    if (
      isBookingError(error, "VALIDATION_FAILED") &&
      error.details.reason === "schedule_required"
    ) {
      throw error;
    }
    if (!isBookingError(error)) throw error;
    failureCode = error.code;
    // A transport-safe payload excludes stack and cause.
    const payload = error.toJSON();
    console.log(payload.code, payload.details);
  }

  expect(resources.items).toHaveLength(1);
  expect(checked).toEqual({ available: true, reason: null });
  expect(instantSlots.slots).toEqual(slots);
  expect(created.status).toBe("confirmed");
  expect(moved.id).toBe(created.id);
  expect(cancelled.status).toBe("cancelled");
  expect(replayed).toEqual(cancelled);
  expect(page.items).toHaveLength(3);
  expect(page.items).toEqual(expect.arrayContaining([cancelled, eveningVisit, corrected]));
  expect(history.events.map((event) => event.type).sort()).toEqual([
    "cancelled",
    "created",
    "rescheduled",
  ]);
  expect((await tenant.bookings.get({ id: abandoned.id })).status).toBe("cancelled");
  expect(hold.status).toBe("held");
  expect(paid).toMatchObject({ id: hold.id, status: "confirmed" });
  expect(expired).toBe(0);
  expect(declinedRequest.status).toBe("pending");
  expect(declined.status).toBe("rejected");
  expect(pendingRequest.status).toBe("pending");
  expect(approved).toMatchObject({ id: pendingRequest.id, status: "confirmed" });
  expect(composed.name).toBe("Second room");
  expect(joined.name).toBe("Third room");
  expect(purged.deletedCount).toBe(0);
  expect(failureCode).toBe("NOT_FOUND");
  expect(log).toHaveBeenCalledOnce();
  expect(await booking.forTenant("other").resources.list()).toEqual({
    items: [],
    nextCursor: null,
  });
});
