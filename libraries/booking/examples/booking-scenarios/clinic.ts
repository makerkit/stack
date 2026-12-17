import assert from "node:assert/strict";
import { createExample } from "./setup.ts";

const { client, date, addResource } = createExample("clinic");
const clinician = await addResource({ kind: "person", name: "Dr. Singh" });
const room = await addResource({ kind: "room", name: "Exam room" });

const visit = await client.bookingTypes.create({
  name: "New patient visit",
  durationMinutes: 30,
  bufferAfterMinutes: 10,
  requiresConfirmation: true,
  assignments: [{ resourceId: clinician.id }, { resourceId: room.id }],
});

const { slots } = await client.availability.list({
  bookingTypeId: visit.id,
  dates: { from: date, to: date, timeZone: "UTC" },
});
const slot = slots[0];
assert.ok(slot, "Expected an available slot for the clinician and room");

const pending = await client.bookings.create({
  bookingTypeId: visit.id,
  startsAt: slot.startsAt,
  attendees: [{ name: "Ada", email: "ada@example.com" }],
  idempotencyKey: "visit-request",
});
assert.equal(pending.status, "pending");
assert.equal(pending.allocations.length, 2);

// In an app, authorize the reviewer before invoking the approval operation.
const approved = await client.bookings.approve(
  { id: pending.id, idempotencyKey: "visit-approval" },
  { expectedVersion: pending.version },
);
assert.equal(approved.status, "confirmed");
assert.deepEqual(approved.allocations, pending.allocations);
console.log(`Clinic visit: ${pending.status} → ${approved.status} at ${approved.startsAt}`);
