import { expect, it } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

it("books both panelists when DST makes their local schedules intersect", async () => {
  const clock = { now: () => new Date("2026-03-01T00:00:00.000Z") };
  const client = createBooking({
    adapter: memoryAdapter({ clock }),
    clock,
  }).forTenant("default");

  for (const { id, timeZone, start, end } of [
    { id: "london", timeZone: "Europe/London", start: "13:00", end: "14:00" },
    { id: "new-york", timeZone: "America/New_York", start: "09:00", end: "11:00" },
  ]) {
    await client.resources.create({ id, kind: "person", name: id });
    await client.schedules.create({
      name: id,
      resourceId: id,
      isDefault: true,
      timeZone,
      rules: [{ weekday: 1, start, end }],
    });
  }

  const panel = await client.bookingTypes.create({
    name: "Interview panel",
    durationMinutes: 30,
    assignments: [{ resourceId: "new-york" }, { resourceId: "london" }],
  });
  const input = { bookingTypeId: panel.id, resourceId: "london" };

  // New York is still on standard time on March 2. London changes clocks later in March.
  const before = "2026-03-02T13:00:00.000Z";
  expect(
    await client.availability.list({
      ...input,
      range: { from: before, to: "2026-03-02T15:00:00.000Z" },
    }),
  ).toEqual({ slots: [] });
  expect(await client.availability.check({ ...input, startsAt: before })).toMatchObject({
    available: false,
  });
  await expect(client.bookings.create({ ...input, startsAt: before })).rejects.toMatchObject({
    code: "OUTSIDE_AVAILABILITY",
  });

  const startsAt = "2026-03-09T13:00:00.000Z";
  const { slots } = await client.availability.list({
    ...input,
    range: { from: startsAt, to: "2026-03-09T15:00:00.000Z" },
  });
  expect(slots[0]).toMatchObject({ startsAt, resourceIds: ["london", "new-york"] });
  expect(await client.availability.check({ ...input, startsAt })).toEqual({
    available: true,
    reason: null,
  });
  const booking = await client.bookings.create({ ...input, startsAt });
  expect(booking.allocations.map(({ resourceId }) => resourceId)).toEqual(["london", "new-york"]);
});
