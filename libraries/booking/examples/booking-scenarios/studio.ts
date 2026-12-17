import assert from "node:assert/strict";
import { isBookingError } from "@makerkit/booking";
import { createExample } from "./setup.ts";

const { client, date } = createExample("studio");
const host = await client.resources.create({ kind: "person", name: "Studio host" });
const schedule = await client.schedules.create({
  resourceId: host.id,
  isDefault: true,
  name: "Daily studio sessions",
  timeZone: "UTC",
  rules: ([1, 2, 3, 4, 5, 6, 7] as const).map((weekday) => ({
    weekday,
    start: "09:00",
    end: "17:00",
  })),
});
const type = await client.bookingTypes.create({
  name: "Recording session",
  durationMinutes: 60,
  assignments: [{ resourceId: host.id, scheduleId: schedule.id }],
  bookingLimits: { perDay: 1 },
});
const series = await client.bookings.createRecurring({
  bookingTypeId: type.id,
  startsAt: `${date}T11:00:00Z`,
  recurrence: { frequency: "weekly", count: 3, timeZone: "UTC" },
  idempotencyKey: "weekly-recording",
});
assert.equal(series.bookings.length, 3);

await assert.rejects(
  client.bookings.create({ bookingTypeId: type.id, startsAt: `${date}T14:00:00Z` }),
  (error: unknown) => isBookingError(error) && error.details.reason === "booking_limit_reached",
);

const [first, second, third] = series.bookings;
assert.ok(first && second && third);
await client.bookings.cancel({ id: second.id, reason: "Second week unavailable" });
assert.equal((await client.bookings.get({ id: first.id })).status, "confirmed");
assert.equal((await client.bookings.get({ id: second.id })).status, "cancelled");
assert.equal((await client.bookings.get({ id: third.id })).status, "confirmed");
console.log(`Studio: created ${series.bookings.length} sessions and cancelled the second`);
