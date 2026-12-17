import { createBooking } from "@makerkit/booking";
import { expect } from "vite-plus/test";
import type { Resource } from "@makerkit/booking";
import { BASE_MS, createCommand, resourceCommand, seedTenant } from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, defineCase, expectOk } from "./helpers.ts";

const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

function resourceAt(tenantId: string, id: string, instant: string) {
  const command = resourceCommand(tenantId, id);
  if (command.type !== "resource.upsert") throw new Error("fixture");
  const resource: Omit<Resource, "version"> = {
    ...command.resource,
    createdAt: instant,
    updatedAt: instant,
  };
  return { ...command, resource };
}

export function precisionCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R6.round-trip",
      suite: "precision",
      title: "edge instants (.001Z, .999Z, years 0001 and 9999) round-trip exactly",
      async run({ adapter }) {
        const t = "precision";
        const instants = [
          "2030-01-07T09:00:00.001Z",
          "2030-01-07T09:00:00.999Z",
          "0001-01-01T00:00:00.000Z",
          "9999-12-31T23:59:59.999Z",
        ];

        for (const [index, instant] of instants.entries()) {
          expectOk(await adapter.execute(resourceAt(t, `r${index}`, instant)));
          const stored = await adapter.read.resources.get({ tenantId: t, id: `r${index}` });
          expect(stored?.createdAt).toBe(instant);
          expect(stored?.updatedAt).toBe(instant);
        }
      },
    }),

    defineCase<Tx>({
      id: "R6.booking-milliseconds",
      suite: "precision",
      title: "booked and blocked ranges keep millisecond precision",
      async run({ adapter }) {
        const t = "ms";
        await seedTenant(adapter, t);
        const command = createCommand(t, "a");
        command.booking.startsAt = "2030-01-07T09:00:00.001Z";
        command.booking.endsAt = "2030-01-07T09:30:00.999Z";
        command.booking.allocations = [
          {
            resourceId: "r0",
            startsAt: "2030-01-07T09:00:00.001Z",
            endsAt: "2030-01-07T09:30:00.999Z",
            blockedStartsAt: "2030-01-07T08:59:59.999Z",
            blockedEndsAt: "2030-01-07T09:30:01.001Z",
          },
        ];
        expectOk(await adapter.execute(command));

        const stored = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        expect(stored?.startsAt).toBe("2030-01-07T09:00:00.001Z");
        expect(stored?.endsAt).toBe("2030-01-07T09:30:00.999Z");
        expect(stored?.allocations[0]).toEqual(command.booking.allocations[0]);

        const [range] = await blockedFor(adapter, t, ["r0"]);
        expect(range?.startMs).toBe(BASE_MS - 1);
        expect(range?.endMs).toBe(BASE_MS + 30 * 60_000 + 1_001);
      },
    }),

    defineCase<Tx>({
      id: "R6.generated-timestamps",
      suite: "precision",
      title: "storage-stamped instants are UTC Z strings with milliseconds",
      async run({ adapter }) {
        const t = "stamps";
        await seedTenant(adapter, t);
        expectOk(
          await adapter.execute({
            type: "schedule.upsert",
            tenantId: t,
            schedule: {
              id: "s0",
              tenantId: t,
              name: "Hours",
              resourceId: null,
              timeZone: "UTC",
              rules: [],
              overrides: [],
              createdAt: "2030-01-01T00:00:00.123Z",
              updatedAt: "2030-01-01T00:00:00.123Z",
            },
          }),
        );
        expectOk(
          await adapter.execute({
            type: "schedule.setOverrides",
            tenantId: t,
            scheduleId: "s0",
            updatedAt: "2030-01-02T00:00:00.456Z",
            overrides: [{ date: "2030-01-08", intervals: [] }],
          }),
        );
        expectOk(await adapter.execute(createCommand(t, "a", { key: "k" })));

        const schedule = await adapter.read.schedules.get({ tenantId: t, id: "s0" });
        const booking = await adapter.read.bookings.get({ tenantId: t, id: "a" });
        const claim = await adapter.read.idempotency.find({
          tenantId: t,
          scope: "create",
          key: "k",
        });
        const events = await adapter.read.events.list({ tenantId: t, bookingId: "a" });

        const instants = [
          schedule?.createdAt,
          schedule?.updatedAt,
          booking?.createdAt,
          booking?.updatedAt,
          claim?.expiresAt,
          ...events.events.map((event) => event.at),
        ];
        for (const instant of instants) {
          expect(instant).toMatch(ISO_MS);
        }
      },
    }),

    defineCase<Tx>({
      id: "R6.offset-input",
      suite: "precision",
      title: "an input with a UTC offset is stored and returned as UTC Z",
      async run({ adapter }) {
        const t = "offset";
        for (const [id, instant] of [
          ["short", "2030-01-07T14:30+05:30"],
          ["canonical", "2030-01-07T09:00:00.000Z"],
        ] as const) {
          const command = resourceAt(t, id, instant);
          expectOk(await adapter.execute(command));
          expect(await adapter.read.resources.get({ tenantId: t, id })).toMatchObject({
            createdAt: "2030-01-07T09:00:00.000Z",
            updatedAt: "2030-01-07T09:00:00.000Z",
          });
        }
        const client = createBooking({
          adapter,
          clock: { now: () => new Date("2030-01-01T00:00:00.000Z") },
        }).forTenant(t);
        await client.resources.create({ id: "host", kind: "person", name: "Host" });
        await client.schedules.create({
          resourceId: "host",
          isDefault: true,
          name: "Hours",
          timeZone: "UTC",
          rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
        });
        await client.bookingTypes.create({
          id: "visit",
          name: "Visit",
          durationMinutes: 30,
          assignments: [{ resourceId: "host" }],
        });

        // 14:30 at +05:30 is 09:00 UTC on Monday 2030-01-07.
        const booking = await client.bookings.create({
          bookingTypeId: "visit",
          startsAt: "2030-01-07T14:30:00+05:30",
        });

        expect(booking.startsAt).toBe("2030-01-07T09:00:00.000Z");
        expect(booking.endsAt).toBe("2030-01-07T09:30:00.000Z");
        const stored = await client.bookings.get({ id: booking.id });
        expect(stored.startsAt).toBe("2030-01-07T09:00:00.000Z");
      },
    }),
  ];
}
