import { createBooking } from "@makerkit/booking";
import type { BookingType } from "@makerkit/booking";
import type { BookingLimitPeriods } from "@makerkit/booking/adapter";
import { expect } from "vite-plus/test";
import {
  at,
  bookingTypeCommand,
  createCommand,
  rescheduleCommand,
  seedTenant,
  statusCommand,
} from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, codeOf, defineCase, expectFailure, expectOk } from "./helpers.ts";

export function lifecycleCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R1.resource-blocks",
      suite: "lifecycle",
      title: "Whole-resource closures and transient spacing use distinct conflict bounds",
      async run({ adapter }) {
        if (!adapter.blocks) return;
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00Z") },
        }).forTenant("blocks");
        const staff = client.staff();
        const { id: resourceId } = await client.resources.create({
          kind: "person",
          name: "Technician",
        });
        await client.schedules.create({
          resourceId,
          name: "Daily",
          isDefault: true,
          timeZone: "UTC",
          rules: [{ weekday: 7, start: "08:00", end: "16:00" }],
        });
        const { id: bookingTypeId } = await client.bookingTypes.create({
          name: "Visit",
          durationMinutes: 30,
          slotIntervalMinutes: 5,
          assignments: [{ resourceId }],
        });
        const time = (hour: string) => `2099-01-04T${hour}:00.000Z`;
        const visit = (hour: string) => ({ bookingTypeId, startsAt: time(hour) });
        const options = { policy: { gapMinutes: 10 } };
        const range = { from: time("09:00"), to: time("13:00") };
        const closure = await staff.blocks.create({
          resourceId,
          startsAt: time("09:30"),
          endsAt: time("10:00"),
          reason: "Break",
        });
        expect((await client.blocks.list({ resourceId, range })).items[0]).not.toHaveProperty(
          "reason",
        );
        expect((await staff.blocks.list({ resourceId, range })).items).toEqual([closure]);
        await expect(client.bookings.create(visit("09:30"))).rejects.toMatchObject({
          code: "SLOT_UNAVAILABLE",
        });
        await staff.bookings.create(visit("10:00"), options);
        expect((await staff.availability.check(visit("10:35"), options)).available).toBe(false);
        await expect(staff.bookings.create(visit("10:35"), options)).rejects.toMatchObject({
          code: "SLOT_UNAVAILABLE",
        });
        expect((await staff.bookings.create(visit("10:40"), options)).startsAt).toBe(time("10:40"));
        await staff.blocks.cancel({ id: closure.id });
        expect((await client.bookings.create(visit("09:30"))).endsAt).toBe(time("10:00"));
      },
    }),
    defineCase<Tx>({
      id: "R3.recurring-series",
      suite: "lifecycle",
      title: "ADR-0026 recurring booking rollback and idempotent ordered hydration",
      async run({ adapter }) {
        if (
          adapter.capabilities.recurringBookings !== true ||
          !adapter.capabilities.joinTransaction
        )
          return;
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant("recurring-series");
        const host = await client.resources.create({ name: "Host", kind: "person" });
        await client.schedules.create({
          resourceId: host.id,
          isDefault: true,
          name: "Daily",
          timeZone: "UTC",
          rules: ([5, 6, 7] as const).map((weekday) => ({ weekday, start: "09:00", end: "11:00" })),
        });
        const type = await client.bookingTypes.create({
          name: "Follow-up",
          durationMinutes: 30,
          bookingLimits: { perDay: 1 },
          assignments: [{ resourceId: host.id }],
        });

        const bookingTypeId = type.id;
        const blocker = await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-03T09:00:00.000Z",
        });
        const request = {
          bookingTypeId,
          startsAt: "2099-01-02T09:00:00.000Z",
          recurrence: { frequency: "daily", count: 3, timeZone: "UTC" } as const,
          idempotencyKey: "daily",
        };
        await expect(client.bookings.createRecurring(request)).rejects.toMatchObject({
          code: "SLOT_UNAVAILABLE",
        });
        expect((await client.bookings.list({})).items).toEqual([blocker]);
        await client.bookings.cancel({ id: blocker.id });

        const series = await client.bookings.createRecurring(request);
        expect(series.bookings.map(({ seriesIndex }) => seriesIndex)).toEqual([0, 1, 2]);
        const cancelled = await client.bookings.cancel({ id: series.bookings[1]!.id });
        const replayed = await client.bookings.createRecurring(request);
        expect(replayed).toEqual({
          seriesId: series.seriesId,
          bookings: [series.bookings[0], cancelled, series.bookings[2]],
        });
      },
    }),

    defineCase<Tx>({
      id: "R1.booking-limits-lifecycle",
      suite: "lifecycle",
      title: "ADR-0025 counts overlapping UTC periods once per booking",
      async run({ adapter }) {
        if (adapter.capabilities.bookingLimits !== true) return;
        const tenantId = "booking-limits-lifecycle";
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant(tenantId);
        const room = await client.resources.create({ kind: "room", name: "Room" });
        await client.schedules.create({
          resourceId: room.id,
          isDefault: true,
          name: "Open around midnight",
          timeZone: "UTC",
          rules: [],
          overrides: [
            { date: "2099-01-04", intervals: [{ start: "22:00", end: "24:00" }] },
            { date: "2099-01-05", intervals: [{ start: "00:00", end: "04:00" }] },
          ],
        });
        const type = await client.bookingTypes.create({
          name: "Weekly",
          durationMinutes: 60,
          slotIntervalMinutes: 30,
          bookingLimits: { perWeek: 1 },
          assignments: [{ resourceId: room.id }],
        });
        const bookingTypeId = type.id;
        const startsAt = "2099-01-04T23:30:00.000Z";
        const next = "2099-01-05T01:00:00.000Z";
        const first = adapter.capabilities.joinTransaction
          ? await client.transaction(async (scoped) => {
              const booking = await scoped.bookings.create({ bookingTypeId, startsAt });
              expect(await scoped.availability.check({ bookingTypeId, startsAt: next })).toEqual({
                available: false,
                reason: "SLOT_UNAVAILABLE",
              });
              return booking;
            })
          : await client.bookings.create({ bookingTypeId, startsAt });
        await expect(
          client.bookings.create({ bookingTypeId, startsAt: next }),
        ).rejects.toMatchObject({ details: { reason: "booking_limit_reached" } });

        const destination = "2099-01-04T23:00:00.000Z";
        const range = { from: destination, to: "2099-01-05T01:30:00.000Z" };
        expect((await client.availability.list({ bookingTypeId, range })).slots).toEqual([]);
        const preview = await client.availability.listForReschedule({ bookingId: first.id, range });
        expect(preview.bookingVersion).toBe(first.version);
        expect(preview.slots.map((slot) => slot.startsAt)).toEqual([
          destination,
          startsAt,
          "2099-01-05T00:00:00.000Z",
          "2099-01-05T00:30:00.000Z",
          next,
        ]);
        const moved = await client.bookings.reschedule(
          { id: first.id, startsAt: destination },
          { expectedVersion: preview.bookingVersion },
        );
        await expect(
          client.bookings.reschedule(
            { id: first.id, startsAt },
            { expectedVersion: preview.bookingVersion },
          ),
        ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
        const second = await client.bookings.create({ bookingTypeId, startsAt: next });
        expect(second.id).not.toBe(first.id);
        await client.bookings.cancel({ id: moved.id });
        const activation = statusCommand(tenantId, moved.id, moved.version + 1, "confirmed");
        const blocker = await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-04T22:00:00.000Z",
        });
        await expect(adapter.execute(activation)).resolves.toEqual({
          ok: false,
          reason: "booking_limit_reached",
        });
        await client.bookings.cancel({ id: blocker.id });
        await expect(adapter.execute(activation)).resolves.toMatchObject({ ok: true });
        await client.bookingTypes.update({ id: type.id, bookingLimits: null });
        expect((await client.bookingTypes.get({ id: type.id })).bookingLimits).toBeUndefined();
      },
    }),

    defineCase<Tx>({
      id: "R1.booking-limit-time-zones",
      suite: "lifecycle",
      title: "limits with a time zone count the calendar periods a booking command carries",
      async run({ adapter }) {
        if (adapter.capabilities.bookingLimitTimeZones !== true) return;
        const tenantId = "booking-limit-time-zones";
        const timeZone = "America/New_York";
        await seedTenant(adapter, tenantId);

        const type = bookingTypeCommand(tenantId, "bt", ["r0"]);
        const limited = (bookingLimits: NonNullable<BookingType["bookingLimits"]>) => ({
          ...type,
          bookingType: { ...type.bookingType, bookingLimits },
        });
        expectOk(await adapter.execute(limited({ perDay: 1, timeZone })));
        expect(
          (await adapter.read.bookingTypes.get({ tenantId, id: "bt" }))?.bookingLimits,
        ).toEqual({ perDay: 1, timeZone });

        // BASE is 04:00 on Monday 7 January in New York, whose day runs 05:00Z to 05:00Z.
        const monday = {
          unit: "day" as const,
          startsAt: "2030-01-07T05:00:00.000Z",
          endsAt: "2030-01-08T05:00:00.000Z",
        };
        const sunday = { ...monday, startsAt: "2030-01-06T05:00:00.000Z", endsAt: monday.startsAt };
        const week = { ...monday, unit: "week" as const, endsAt: "2030-01-14T05:00:00.000Z" };
        const inZone = (...periods: BookingLimitPeriods["periods"]) => ({
          limitPeriods: { timeZone, periods },
        });

        // A command without periods, or with those of another zone, was computed against other limits.
        const first = createCommand(tenantId, "first");
        expectFailure(await adapter.execute(first), "version_mismatch");
        expectFailure(
          await adapter.execute({
            ...first,
            limitPeriods: { timeZone: "Europe/Rome", periods: [monday] },
          }),
          "version_mismatch",
        );

        // The periods of a limited unit must cover the booked window without a gap.
        const uncovered = [
          [{ ...monday, endsAt: at(15) }],
          [{ ...monday, startsAt: at(15) }],
          [
            { ...monday, endsAt: at(10) },
            { ...monday, startsAt: at(20) },
          ],
        ];
        for (const periods of uncovered) {
          expect(await codeOf(adapter, { ...first, ...inZone(...periods) })).toBe("ADAPTER_ERROR");
        }
        expect(await blockedFor(adapter, tenantId, ["r0"])).toEqual([]);

        expectOk(await adapter.execute({ ...first, ...inZone(monday) }), "first");

        // 20:00 the same New York day is on the next UTC day; 23:00 the day before is not.
        const evening = createCommand(tenantId, "evening", { start: 16 * 60, end: 16 * 60 + 30 });
        expectFailure(
          await adapter.execute({ ...evening, ...inZone(monday) }),
          "booking_limit_reached",
        );
        const previous = createCommand(tenantId, "previous", { start: -300, end: -270 });
        expectOk(await adapter.execute({ ...previous, ...inZone(sunday) }), "previous");
        expect(
          await adapter.read.bookings.countForLimits!({
            tenantId,
            bookingTypeId: "bt",
            periods: [sunday, monday].map(({ startsAt, endsAt }) => ({
              startMs: Date.parse(startsAt),
              endMs: Date.parse(endsAt),
            })),
          }),
        ).toEqual({ counts: [1, 1] });

        // A move counts the destination periods without the booking itself.
        expectFailure(
          await adapter.execute({
            ...rescheduleCommand(tenantId, "previous", 1, 60, 90),
            ...inZone(monday),
          }),
          "booking_limit_reached",
        );
        expectOk(
          await adapter.execute({
            ...rescheduleCommand(tenantId, "first", 1, 60, 90),
            ...inZone(monday),
          }),
        );

        // A status command carries no periods, so it cannot reactivate under these limits.
        expectOk(await adapter.execute(statusCommand(tenantId, "first", 2, "cancelled")));
        expectFailure(
          await adapter.execute(statusCommand(tenantId, "first", 3, "confirmed")),
          "version_mismatch",
        );

        // A weekly limit added later needs weekly periods too.
        expectOk(await adapter.execute(limited({ perDay: 1, perWeek: 1, timeZone })));
        const second = createCommand(tenantId, "second");
        expectFailure(await adapter.execute({ ...second, ...inZone(monday) }), "version_mismatch");
        expectOk(await adapter.execute({ ...second, ...inZone(monday, week) }), "second");
        const third = createCommand(tenantId, "third", { start: 24 * 60, end: 24 * 60 + 30 });
        const tuesday = { ...monday, startsAt: monday.endsAt, endsAt: "2030-01-09T05:00:00.000Z" };
        expectFailure(
          await adapter.execute({ ...third, ...inZone(tuesday, week) }),
          "booking_limit_reached",
        );

        // Once the zone is gone, periods are stale and days are UTC days again.
        expectOk(await adapter.execute(limited({ perDay: 1 })));
        expectFailure(
          await adapter.execute({ ...third, ...inZone(tuesday, week) }),
          "version_mismatch",
        );
        expectOk(await adapter.execute(third), "third");
      },
    }),

    defineCase<Tx>({
      id: "R1.booking-limit-time-zones-service",
      suite: "lifecycle",
      title: "the service counts a daily limit by the calendar day of the limit time zone",
      async run({ adapter }) {
        if (adapter.capabilities.bookingLimitTimeZones !== true) return;
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant("booking-limit-time-zones-service");
        const room = await client.resources.create({ kind: "room", name: "Room" });
        await client.schedules.create({
          resourceId: room.id,
          isDefault: true,
          name: "Two open days",
          timeZone: "UTC",
          rules: [],
          overrides: ["2099-01-05", "2099-01-06"].map((date) => ({
            date,
            intervals: [{ start: "00:00", end: "24:00" }],
          })),
        });
        const limits = { perDay: 1, timeZone: "America/New_York" };
        const type = await client.bookingTypes.create({
          name: "Daily",
          durationMinutes: 60,
          bookingLimits: limits,
          assignments: [{ resourceId: room.id }],
        });
        expect(type.bookingLimits).toEqual(limits);
        expect((await client.bookingTypes.get({ id: type.id })).bookingLimits).toEqual(limits);
        const bookingTypeId = type.id;

        // Monday 5 January in New York runs from 05:00Z to 05:00Z the next day.
        await client.bookings.create({ bookingTypeId, startsAt: "2099-01-05T23:00:00.000Z" });
        const sameLocalDay = { bookingTypeId, startsAt: "2099-01-06T02:00:00.000Z" };
        expect(await client.availability.check(sameLocalDay)).toEqual({
          available: false,
          reason: "SLOT_UNAVAILABLE",
        });
        await expect(client.bookings.create(sameLocalDay)).rejects.toMatchObject({
          details: { reason: "booking_limit_reached" },
        });
        const previousLocalDay = await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-05T03:00:00.000Z",
        });
        await expect(
          client.bookings.reschedule({
            id: previousLocalDay.id,
            startsAt: "2099-01-06T01:00:00.000Z",
          }),
        ).rejects.toMatchObject({ details: { reason: "booking_limit_reached" } });

        // An edit that leaves the limits alone keeps their zone; new limits replace it.
        const renamed = await client.bookingTypes.update({ id: type.id, name: "Renamed" });
        expect(renamed.bookingLimits).toEqual(limits);
        const utc = await client.bookingTypes.update({ id: type.id, bookingLimits: { perDay: 1 } });
        expect(utc.bookingLimits).toEqual({ perDay: 1 });
        await expect(client.bookings.create(sameLocalDay)).resolves.toMatchObject({
          status: "confirmed",
        });
      },
    }),

    defineCase<Tx>({
      id: "R1.capacity-lifecycle",
      suite: "lifecycle",
      title: "ADR-0024 shared seats use peak buffered occupancy and release on cancellation",
      async run({ adapter }) {
        if (adapter.capabilities.capacity !== true) return;
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant("capacity-lifecycle");
        const room = await client.resources.create({ name: "Room", kind: "room", capacity: 3 });
        await client.schedules.create({
          name: "Open",
          resourceId: room.id,
          isDefault: true,
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "11:00" }] }],
        });
        const type = await client.bookingTypes.create({
          name: "Room booking",
          durationMinutes: 30,
          slotIntervalMinutes: 15,
          assignments: [{ resourceId: room.id }],
        });

        const bookingTypeId = type.id;
        const first = await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-02T09:00:00.000Z",
          seats: 2,
        });
        await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-02T09:30:00.000Z",
          seats: 2,
        });
        const startsAt = "2099-01-02T09:15:00.000Z";
        expect(await client.availability.check({ bookingTypeId, startsAt, seats: 2 })).toEqual({
          available: false,
          reason: "SLOT_UNAVAILABLE",
        });
        const last = await client.bookings.create({ bookingTypeId, startsAt });
        expect(last.allocations).toHaveLength(1);
        await client.bookings.cancel({ id: first.id });
        const replacement = await client.bookings.create({
          bookingTypeId,
          startsAt: "2099-01-02T09:00:00.000Z",
          seats: 2,
        });
        const moved = await client.bookings.reschedule({
          id: replacement.id,
          startsAt: "2099-01-02T10:00:00.000Z",
        });
        expect(moved.allocations[0]).toMatchObject({ seats: 2, resourceId: room.id });
      },
    }),

    defineCase<Tx>({
      id: "R1.round-robin-lifecycle",
      suite: "lifecycle",
      title: "ADR-0023 rotates eligible hosts once per successful create",
      async run({ adapter }) {
        if (adapter.capabilities.roundRobin !== true) return;
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant("round-robin-lifecycle");
        const hours = await client.schedules.create({
          name: "Shared hours",
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
        });
        for (const id of ["host-a", "host-b"]) {
          await client.resources.create({ id, name: id, kind: "person" });
        }
        const type = await client.bookingTypes.create({
          id: "pool",
          name: "Host pool",
          durationMinutes: 30,
          assignmentStrategy: "round-robin",
          assignments: [
            { resourceId: "host-b", scheduleId: hours.id },
            { resourceId: "host-a", scheduleId: hours.id },
          ],
        });
        expect(type.assignmentStrategy).toBe("round-robin");

        const atNine = {
          bookingTypeId: type.id,
          startsAt: "2099-01-02T09:00:00.000Z",
          idempotencyKey: "first",
        };
        const first = await client.bookings.create(atNine);
        expect(first.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-a"]);
        const second = await client.bookings.create({ ...atNine, idempotencyKey: "second" });
        expect(second.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-b"]);
        expect(await client.bookings.create(atNine)).toEqual(first);

        const moved = await client.bookings.reschedule({
          id: first.id,
          startsAt: "2099-01-02T10:00:00.000Z",
        });
        expect(moved.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-a"]);
        await client.bookings.cancel({ id: second.id });
        const third = await client.bookings.create({
          bookingTypeId: type.id,
          startsAt: "2099-01-02T11:00:00.000Z",
        });
        expect(third.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-a"]);
        await client.bookingTypes.update({ id: type.id, name: "Renamed pool" });
        const fourth = await client.bookings.create({
          bookingTypeId: type.id,
          startsAt: "2099-01-02T11:30:00.000Z",
        });
        expect(fourth.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-b"]);
        const pinned = await client.bookings.create({
          bookingTypeId: type.id,
          startsAt: "2099-01-02T11:30:00.000Z",
          resourceId: "host-a",
        });
        expect(pinned.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-a"]);
        await client.bookingTypes.update({ id: type.id, assignmentStrategy: "collective" });
        await client.bookingTypes.update({ id: type.id, assignmentStrategy: "round-robin" });
        const reset = await client.bookings.create({
          bookingTypeId: type.id,
          startsAt: "2099-01-02T10:30:00.000Z",
        });
        expect(reset.allocations.map(({ resourceId }) => resourceId)).toEqual(["host-a"]);
      },
    }),

    defineCase<Tx>({
      id: "R1.fixed-resource-set-lifecycle",
      suite: "lifecycle",
      title: "ADR-0022 create, replay, move and release a fixed set of resources",
      async run({ adapter }) {
        const tenantId = "fixed-resource-set-lifecycle";
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2099-01-01T00:00:00.000Z") },
        }).forTenant(tenantId);
        const schedule = await client.schedules.create({
          name: "Shared hours",
          timeZone: "UTC",
          rules: [],
          overrides: [{ date: "2099-01-02", intervals: [{ start: "09:00", end: "12:00" }] }],
        });
        const resourceIds = ["host", "room"] as const;
        for (const id of resourceIds) {
          await client.resources.create({ id, name: id, kind: id });
        }
        await client.bookingTypes.create({
          id: "visit",
          name: "Visit",
          durationMinutes: 30,
          slotIntervalMinutes: 15,
          assignments: [
            { resourceId: resourceIds[0], scheduleId: schedule.id },
            { resourceId: resourceIds[1], scheduleId: schedule.id },
          ],
        });

        const startsAt = "2099-01-02T09:00:00.000Z";
        const destination = "2099-01-02T09:15:00.000Z";
        const request = { bookingTypeId: "visit", startsAt, idempotencyKey: "reserve" };
        const booking = await client.bookings.create(request);
        expect(booking.allocations.map(({ resourceId }) => resourceId)).toEqual(resourceIds);
        expect(await client.bookings.create(request)).toEqual(booking);

        const moved = await client.bookings.reschedule({ id: booking.id, startsAt: destination });
        expect(
          moved.allocations.map(({ resourceId, startsAt }) => ({ resourceId, startsAt })),
        ).toEqual(resourceIds.map((resourceId) => ({ resourceId, startsAt: destination })));
        expect(await client.bookings.create(request)).toEqual(moved);
        await client.bookings.cancel({ id: booking.id });
        expect(
          await client.availability.check({ bookingTypeId: "visit", startsAt: destination }),
        ).toEqual({ available: true, reason: null });
      },
    }),

    defineCase<Tx>({
      id: "R1.overlap",
      suite: "lifecycle",
      title: "C37/D5 adjacent bookings succeed; C39/D7 overlapping ones conflict",
      async run({ adapter }) {
        const t = "overlap";
        await seedTenant(adapter, t, ["r0", "r1"]);

        expectOk(await adapter.execute(createCommand(t, "a", { start: 0, end: 30 })), "a");
        // Half-open ranges: [0,30) and [30,60) only touch.
        expectOk(await adapter.execute(createCommand(t, "b", { start: 30, end: 60 })), "b");
        expectFailure(
          await adapter.execute(createCommand(t, "c", { start: 15, end: 45 })),
          "conflict",
        );
        // Another resource is independent.
        expectOk(
          await adapter.execute(createCommand(t, "d", { resources: ["r1"], start: 15, end: 45 })),
        );
        expect(await adapter.read.bookings.get({ tenantId: t, id: "c" })).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R1.buffers",
      suite: "lifecycle",
      title: "C30-C31 buffers extend the blocked range, not the booked range",
      async run({ adapter }) {
        const t = "buffers";
        await seedTenant(adapter, t);

        expectOk(
          await adapter.execute(createCommand(t, "a", { start: 0, end: 30, bufferAfter: 15 })),
        );
        // Starts inside A's trailing buffer: blocked ranges overlap although booked ranges do not.
        expectFailure(
          await adapter.execute(createCommand(t, "b", { start: 30, end: 60 })),
          "conflict",
        );
        expectOk(await adapter.execute(createCommand(t, "c", { start: 45, end: 75 })), "c");

        const [first] = await blockedFor(adapter, t, ["r0"]);
        expect(first?.endMs).toBe(Date.parse(at(45)));
      },
    }),

    defineCase<Tx>({
      id: "R1.reschedule-self-overlap",
      suite: "lifecycle",
      title: "N6/D8 reschedule over its own old range succeeds; over another booking conflicts",
      async run({ adapter }) {
        const t = "n6";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "a", { start: 0, end: 30 })));
        expectOk(await adapter.execute(createCommand(t, "other", { start: 60, end: 90 })));

        // 15 minutes later still overlaps A's own old range.
        expectOk(await adapter.execute(rescheduleCommand(t, "a", 1, 15, 45)), "a");
        const moved = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        expect(moved).toMatchObject({ id: "a", version: 2, startsAt: at(15), endsAt: at(45) });

        // Overlapping the other booking fails and rolls everything back.
        expectFailure(
          await adapter.execute(rescheduleCommand(t, "a", 2, 75, 105, { key: "move-fail" })),
          "conflict",
        );
        const unchanged = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        expect(unchanged).toMatchObject({ version: 2, startsAt: at(15), endsAt: at(45) });
        expect(
          (await adapter.read.events.list({ tenantId: t, bookingId: "a" })).events,
        ).toHaveLength(2);
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "move-fail" }),
        ).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R2.cancel-rebook-reactivate",
      suite: "lifecycle",
      title: "N7 cancel then rebook succeeds; reactivating the old booking conflicts",
      async run({ adapter }) {
        const t = "n7";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "old", { start: 0, end: 30 })));

        expectOk(await adapter.execute(statusCommand(t, "old", 1, "cancelled")), "old");
        expect(await blockedFor(adapter, t, ["r0"])).toEqual([]);

        expectOk(await adapter.execute(createCommand(t, "new", { start: 0, end: 30 })), "new");

        // R2: setting blocking back to true must re-check exclusion.
        expectFailure(await adapter.execute(statusCommand(t, "old", 2, "confirmed")), "conflict");
        const old = await adapter.read.bookings.get({ tenantId: t, id: "old" });
        expect(old).toMatchObject({ status: "cancelled", version: 2 });
        expect(old?.cancellation).not.toBeNull();
        expect((await blockedFor(adapter, t, ["r0"])).map((range) => range.bookingId)).toEqual([
          "new",
        ]);
      },
    }),

    defineCase<Tx>({
      id: "R2.reactivate-free-slot",
      suite: "lifecycle",
      title: "reactivating into a still-free slot restores blocking",
      async run({ adapter }) {
        const t = "react";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "a", { start: 0, end: 30 })));
        expectOk(await adapter.execute(statusCommand(t, "a", 1, "cancelled")));
        expectOk(await adapter.execute(statusCommand(t, "a", 2, "confirmed")), "a");

        const booking = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        expect(booking).toMatchObject({ status: "confirmed", version: 3, cancellation: null });
        expect(await blockedFor(adapter, t, ["r0"])).toHaveLength(1);
      },
    }),

    defineCase<Tx>({
      id: "R3.versions",
      suite: "lifecycle",
      title: "a stale expectedVersion returns version_mismatch and writes nothing",
      async run({ adapter }) {
        const t = "versions";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "a", { start: 0, end: 30 })));

        expectFailure(
          await adapter.execute(rescheduleCommand(t, "a", 5, 60, 90)),
          "version_mismatch",
        );
        expectFailure(
          await adapter.execute(statusCommand(t, "a", 5, "cancelled")),
          "version_mismatch",
        );

        const booking = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        expect(booking).toMatchObject({ version: 1, status: "confirmed", startsAt: at(0) });
        expect(
          (await adapter.read.events.list({ tenantId: t, bookingId: "a" })).events,
        ).toHaveLength(1);
      },
    }),
  ];
}
