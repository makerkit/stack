import assert from "node:assert/strict";
import { createExample } from "./setup.ts";

const { client, date, addResource } = createExample("fitness");
const studio = await addResource({ kind: "room", name: "Studio", capacity: 4 });
const lesson = await client.bookingTypes.create({
  name: "Intro to Pilates",
  durationMinutes: 45,
  slotIntervalMinutes: 15,
  assignments: [{ resourceId: studio.id }],
});
const slot = { bookingTypeId: lesson.id, startsAt: `${date}T10:00:00Z` };

await client.bookings.create({ ...slot, seats: 2, idempotencyKey: "first-group" });
const hold = await client.bookings.hold({
  ...slot,
  seats: 2,
  ttlMinutes: 5,
  idempotencyKey: "second-group-hold",
});
assert.equal(hold.status, "held");
assert.equal((await client.availability.check({ ...slot, seats: 1 })).available, false);

const confirmed = await client.bookings.confirm({
  id: hold.id,
  idempotencyKey: "second-group-confirm",
});
assert.equal(confirmed.status, "confirmed");
assert.equal(confirmed.allocations[0]?.seats, 2);
console.log(`Class: all 4 seats reserved at ${confirmed.startsAt}`);
