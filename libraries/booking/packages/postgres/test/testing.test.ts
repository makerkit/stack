// Consumer-style: imports the built `./testing` entry exactly as an application would.
import { isBookingError } from "@makerkit/booking";
import { createTestBooking } from "@makerkit/booking-postgres/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, describe, expect, it } from "vite-plus/test";

describe("createTestBooking", () => {
  const opened: { close(): Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((booking) => booking.close()));
  });

  it("books on PGlite with the real migrations, including the exclusion constraint", async () => {
    const booking = await createTestBooking({
      clock: { now: () => new Date("2026-03-01T00:00:00.000Z") },
    });
    opened.push(booking);
    const client = booking.forTenant("acme");

    const room = await client.resources.create({ kind: "room", name: "Room 1" });
    await client.schedules.create({
      resourceId: room.id,
      isDefault: true,
      name: "Weekdays",
      timeZone: "Europe/London",
      rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
    });
    const intro = await client.bookingTypes.create({
      name: "Intro call",
      durationMinutes: 30,
      assignments: [{ resourceId: room.id }],
    });
    const first = await client.bookings.create({
      bookingTypeId: intro.id,
      startsAt: "2026-03-02T09:00:00.000Z",
    });

    expect(first).toMatchObject({ status: "confirmed", tenantId: "acme" });
    const error: unknown = await client.bookings
      .create({ bookingTypeId: intro.id, startsAt: "2026-03-02T09:00:00.000Z" })
      .catch((failure: unknown) => failure);
    expect(isBookingError(error, "SLOT_UNAVAILABLE")).toBe(true);
    expect(await booking.adapter.checkSchema()).toEqual({ version: 1 });
  });

  it("installs into a custom schema and keeps tenants apart", async () => {
    const booking = await createTestBooking({ schema: "App_Booking" });
    opened.push(booking);
    await booking.forTenant("a").resources.create({ id: "room", kind: "room", name: "A" });

    expect((await booking.forTenant("b").resources.list()).items).toEqual([]);
    const { rows } = await booking.executor.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM "App_Booking".resources',
      [],
    );
    expect(rows).toEqual([{ tenant_id: "a" }]);
  });

  it("reports an invalid schema name as BookingError VALIDATION_FAILED, not a kit error", async () => {
    const error: unknown = await createTestBooking({ schema: "public" }).catch(
      (failure: unknown) => failure,
    );

    expect(isBookingError(error, "VALIDATION_FAILED")).toBe(true);
    expect(error).toMatchObject({
      details: { reason: "invalid_schema", value: "reserved", path: ["schema"] },
    });
  });
});

/** One bookable room with three hours open on `day`, on a PGlite service with `clock`. */
async function openRoom(start: string, day: string) {
  const clock = fakeClock(start);
  const booking = await createTestBooking({ clock });
  const client = booking.forTenant("tenant");
  const room = await client.resources.create({ kind: "room", name: "Studio" });
  await client.schedules.create({
    resourceId: room.id,
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
    overrides: [{ date: day, intervals: [{ start: "09:00", end: "12:00" }] }],
  });
  const type = await client.bookingTypes.create({
    name: "Visit",
    durationMinutes: 30,
    assignments: [{ resourceId: room.id }],
  });
  return { booking, clock, client, bookingTypeId: type.id };
}

describe("createTestBooking with an injected clock", () => {
  it("accepts an idempotency key when the fake clock is behind the database clock", async () => {
    const { booking, client, bookingTypeId } = await openRoom("2026-11-16T08:00:00Z", "2026-11-16");
    try {
      const request = {
        bookingTypeId,
        startsAt: "2026-11-16T09:00:00.000Z",
        idempotencyKey: "visit",
      };
      const first = await client.bookings.create(request);
      expect(first).toMatchObject({ status: "confirmed" });

      // The claim is live at the fake time, so the retry replays the first booking.
      await expect(client.bookings.create(request)).resolves.toMatchObject({ id: first.id });
    } finally {
      await booking.close();
    }
  });

  it("sets hold deadlines and expires holds by the injected clock, as the memory adapter does", async () => {
    const { booking, clock, client, bookingTypeId } = await openRoom(
      "2099-01-02T08:55:00.000Z",
      "2099-01-02",
    );
    try {
      const hold = await client.bookings.hold({
        bookingTypeId,
        startsAt: "2099-01-02T10:00:00.000Z",
        ttlMinutes: 2,
      });
      expect(hold.holdExpiresAt).toBe("2099-01-02T08:57:00.000Z");

      clock.set("2099-01-02T08:56:59.999Z");
      expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 0 });
      clock.set("2099-01-02T08:58:00.000Z");
      expect(await client.maintenance.expireHolds()).toMatchObject({ expired: 1 });
    } finally {
      await booking.close();
    }
  });
});
