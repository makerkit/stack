import { createBooking } from "@makerkit/booking";
import { expandSchedule } from "@makerkit/booking-core";
import { expect } from "vite-plus/test";
import type { ConformanceCase } from "../types.ts";
import { defineCase } from "./helpers.ts";

export function scheduleRemovalCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R3.schedule-remove-overrides",
      suite: "schedules",
      title:
        "removal restores weekly inheritance, retains closed dates, and rolls back with its owner",
      needs: ["ownedTransaction"],
      async run({ adapter }) {
        const client = createBooking({ adapter }).forTenant("schedule-removal");
        const schedule = await client.schedules.create({
          name: "Hours",
          timeZone: "Asia/Tokyo",
          rules: [{ weekday: 1, start: "09:00", end: "10:00" }],
          overrides: [
            { date: "2030-01-07", intervals: [] },
            { date: "2030-01-14", intervals: [] },
          ],
        });
        const input = { id: schedule.id, dates: ["2030-01-07"] };
        await expect(
          client.transaction(async (tx) => {
            const changed = await tx.schedules.removeOverrides(input);
            expect(changed.overrides).toEqual([schedule.overrides[1]]);
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        expect(await client.schedules.get({ id: schedule.id })).toEqual(schedule);

        const updated = await client.schedules.removeOverrides(input);
        expect(updated).toMatchObject({ version: 2, overrides: [schedule.overrides[1]] });
        expect(
          expandSchedule({
            schedule: updated,
            range: { from: "2030-01-06T15:00:00Z", to: "2030-01-14T15:00:00Z" },
          }).intervals,
        ).toEqual([{ startsAt: "2030-01-07T00:00:00.000Z", endsAt: "2030-01-07T01:00:00.000Z" }]);
        await expect(
          client.forTenant("other").schedules.removeOverrides(input),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      },
    }),
  ];
}
