import { BookingError } from "@makerkit/booking-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { createBooking } from "../src/create-booking.ts";
import { memoryAdapter } from "../src/memory.ts";

async function fixture() {
  const adapter = memoryAdapter();
  const client = createBooking({
    adapter,
    clock: { now: () => new Date("2031-01-01T00:00:00.000Z") },
  }).forTenant("default");

  await client.resources.create({ id: "r", kind: "room", name: "Room" });
  await client.schedules.create({
    resourceId: "r",
    isDefault: true,
    name: "Hours",
    timeZone: "UTC",
    rules: [],
  });
  await client.bookingTypes.create({
    id: "existing",
    name: "Meeting",
    durationMinutes: 30,
    assignments: [{ resourceId: "r" }],
  });

  return { adapter, client };
}

describe("PRD 09 DEC012 booking-type duration cap", () => {
  it.each(["create", "update"] as const)(
    "%s accepts the inclusive 527,040-minute duration limit",
    async (method) => {
      const { client } = await fixture();
      const result = await client.bookingTypes[method]({
        id: method === "create" ? "new" : "existing",
        name: "Long meeting",
        durationMinutes: 527_040,
        assignments: [{ resourceId: "r" }],
      });

      expect(result.durationMinutes).toBe(527_040);
      expect(await client.bookingTypes.get({ id: result.id })).toEqual(result);
    },
  );

  it.each(["create", "update"] as const)(
    "%s rejects 527,041 minutes before persisting",
    async (method) => {
      const { adapter, client } = await fixture();
      const execute = vi.spyOn(adapter, "execute");
      const operation = client.bookingTypes[method]({
        id: method === "create" ? "new" : "existing",
        name: "Too long",
        durationMinutes: 527_041,
        assignments: [{ resourceId: "r" }],
      });

      await expect(operation).rejects.toBeInstanceOf(BookingError);
      await expect(operation).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: {
          reason: "out_of_range",
          path: ["durationMinutes"],
          value: "527041",
        },
      });
      expect(execute).not.toHaveBeenCalled();
      expect((await client.bookingTypes.get({ id: "existing" })).durationMinutes).toBe(30);
    },
  );
});
