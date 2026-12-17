import { MAX_BOOKING_DURATION_MINUTES } from "@makerkit/booking-core";
import { describe, expect, it } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

const now = "2031-01-01T00:00:00.000Z";

async function setup() {
  const client = createBooking({
    adapter: memoryAdapter(),
    clock: { now: () => new Date(now) },
  }).forTenant("default");
  await client.resources.create({ id: "resource", kind: "room", name: "Room" });
  await client.schedules.create({
    name: "Hours",
    timeZone: "UTC",
    resourceId: "resource",
    isDefault: true,
    rules: [{ weekday: 5, start: "09:00", end: "17:00" }],
  });

  return client;
}

const typeInput = {
  id: "type",
  name: "Visit",
  durationMinutes: 30,
  assignments: [{ resourceId: "resource" }] as [{ resourceId: string }],
};

// Regression tests for the adversarial review; original fixtures.
describe("buffer cap", () => {
  it.each(["bufferBeforeMinutes", "bufferAfterMinutes"] as const)(
    "rejects %s above the duration cap on create and update",
    async (field) => {
      const client = await setup();
      const tooLarge = MAX_BOOKING_DURATION_MINUTES + 1;
      const rejection = {
        code: "VALIDATION_FAILED",
        details: { reason: "out_of_range", path: [field] },
      };

      await expect(
        client.bookingTypes.create({ ...typeInput, [field]: tooLarge }),
      ).rejects.toMatchObject(rejection);

      await client.bookingTypes.create(typeInput);
      await expect(
        client.bookingTypes.update({ id: "type", [field]: tooLarge }),
      ).rejects.toMatchObject(rejection);
    },
  );

  it("keeps availability usable with buffers exactly at the cap", async () => {
    const client = await setup();
    await client.bookingTypes.create({
      ...typeInput,
      bufferBeforeMinutes: MAX_BOOKING_DURATION_MINUTES,
      bufferAfterMinutes: MAX_BOOKING_DURATION_MINUTES,
    });

    const { slots } = await client.availability.list({
      bookingTypeId: "type",
      range: { from: "2031-01-03T00:00:00.000Z", to: "2031-01-04T00:00:00.000Z" },
    });
    expect(slots).toHaveLength(16);
  });
});

describe("metadata key order", () => {
  it("preserves insertion order at every nesting level", async () => {
    const client = await setup();
    const metadata = { first: 1, second: { a: 1, b: [{ x: 1, y: 2 }] }, third: 3 };

    const resource = await client.resources.create({ kind: "room", name: "Other", metadata });

    expect(JSON.stringify(resource.metadata)).toBe(JSON.stringify(metadata));
  });
});

describe("transaction callback", () => {
  it("rejects a non-function callback with VALIDATION_FAILED", async () => {
    const client = await setup();

    await expect(client.transaction(undefined as never)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason: "invalid_input", path: ["fn"] },
    });
  });
});
