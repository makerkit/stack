import { expect } from "vite-plus/test";
import type { BookingCommand } from "@makerkit/booking/adapter";
import {
  DEFAULT_SCHEDULE_ID,
  at,
  bookingTypeCommand,
  createCommand,
  rescheduleCommand,
  resourceCommand,
  scheduleCommand,
  seedTenant,
  statusCommand,
} from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import {
  blockedFor,
  codeOf,
  defineCase,
  expectFailure,
  expectOk,
  expectSanitized,
} from "./helpers.ts";

const STAMP = "2030-01-01T00:00:00.123Z";

export function commandCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R3.catalogue",
      suite: "commands",
      title: "every command type returns contract results",
      async run({ adapter }) {
        const t = "catalogue";

        expectOk(await adapter.execute(scheduleCommand(t, DEFAULT_SCHEDULE_ID)), null);
        expect(await adapter.execute(resourceCommand(t, "r0", DEFAULT_SCHEDULE_ID))).toEqual({
          ok: true,
          replayed: false,
          bookingId: null,
          affected: 1,
        });
        expectOk(await adapter.execute(bookingTypeCommand(t, "bt", ["r0"])), null);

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
              rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
              overrides: [],
              createdAt: STAMP,
              updatedAt: STAMP,
            },
          }),
          null,
        );
        expectOk(
          await adapter.execute({
            type: "schedule.setOverrides",
            tenantId: t,
            scheduleId: "s0",
            updatedAt: at(0),
            overrides: [{ date: "2030-01-08", intervals: [] }],
          }),
          null,
        );

        expectOk(await adapter.execute(createCommand(t, "b0")), "b0");
        expectOk(await adapter.execute(rescheduleCommand(t, "b0", 1, 60, 90)), "b0");
        expectOk(await adapter.execute(statusCommand(t, "b0", 2, "cancelled")), "b0");

        const purge = await adapter.execute({
          type: "idempotency.purgeExpired",
          tenantId: t,
          before: at(0),
        });
        expect(purge).toMatchObject({ ok: true, replayed: false });

        expectOk(await adapter.execute({ type: "schedule.delete", tenantId: t, scheduleId: "s0" }));
        expect(await adapter.read.schedules.get({ tenantId: t, id: "s0" })).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.schedule-required",
      suite: "commands",
      title: "an active assignment without a schedule needs its resource's default schedule",
      async run({ adapter }) {
        const t = "schedule-required";
        await adapter.execute(scheduleCommand(t, DEFAULT_SCHEDULE_ID));
        await adapter.execute(resourceCommand(t, "bare"));
        await adapter.execute(resourceCommand(t, "r0", DEFAULT_SCHEDULE_ID));

        expectFailure(await adapter.execute(bookingTypeCommand(t, "bt", ["bare"])), "conflict");
        expect(await adapter.read.bookingTypes.get({ tenantId: t, id: "bt" })).toBeNull();

        // Archived types use no schedule, so they may name a resource without a default.
        const archived = bookingTypeCommand(t, "archived", ["bare"]) as Extract<
          BookingCommand,
          { type: "bookingType.upsert" }
        >;
        expectOk(
          await adapter.execute({
            ...archived,
            bookingType: { ...archived.bookingType, archivedAt: STAMP },
          }),
        );

        expectOk(await adapter.execute(bookingTypeCommand(t, "bt", ["r0"])));
        const clear = resourceCommand(t, "r0") as Extract<
          BookingCommand,
          { type: "resource.upsert" }
        >;
        expectFailure(await adapter.execute({ ...clear, expectedVersion: 1 }), "conflict");
        expect(await adapter.read.resources.get({ tenantId: t, id: "r0" })).toMatchObject({
          defaultScheduleId: DEFAULT_SCHEDULE_ID,
          version: 1,
        });
      },
    }),

    defineCase<Tx>({
      id: "R3.failure-results",
      suite: "commands",
      title: "not_found, version_mismatch and slug_taken are values, not errors",
      async run({ adapter }) {
        const t = "failures";
        await seedTenant(adapter, t);

        expectFailure(
          await adapter.execute(rescheduleCommand(t, "missing", 1, 0, 30)),
          "not_found",
        );
        expectFailure(
          await adapter.execute(statusCommand(t, "missing", 1, "cancelled")),
          "not_found",
        );

        // Insert-only (expectedVersion 0) on an existing resource must report a stale version.
        const existing = resourceCommand(t, "r0", DEFAULT_SCHEDULE_ID);
        if (existing.type !== "resource.upsert") throw new Error("fixture");
        expectFailure(
          await adapter.execute({ ...existing, expectedVersion: 0 }),
          "version_mismatch",
        );

        const first = bookingTypeCommand(t, "slug-a", ["r0"]);
        const second = bookingTypeCommand(t, "slug-b", ["r0"]);
        if (first.type !== "bookingType.upsert" || second.type !== "bookingType.upsert") {
          throw new Error("fixture");
        }
        expectOk(
          await adapter.execute({
            ...first,
            bookingType: { ...first.bookingType, slug: "same" },
          }),
        );
        expectFailure(
          await adapter.execute({
            ...second,
            bookingType: { ...second.bookingType, slug: "same" },
          }),
          "slug_taken",
        );
      },
    }),

    defineCase<Tx>({
      id: "R3.unknown-command",
      suite: "commands",
      title: "an unknown command type throws ADAPTER_ERROR without writes",
      async run({ adapter }) {
        const unknown = {
          type: "booking.teleport",
          tenantId: "unknown",
        } as unknown as BookingCommand;
        expect(await codeOf(adapter, unknown)).toBe("ADAPTER_ERROR");
      },
    }),

    defineCase<Tx>({
      id: "R3.multi-resource-atomic",
      suite: "commands",
      title: "a conflict on the second resource leaves no allocation, event or claim behind",
      async run({ adapter }) {
        const t = "multi";
        await seedTenant(adapter, t, ["r0", "r1"]);
        expectOk(await adapter.execute(createCommand(t, "blocker", { resources: ["r1"] })));

        const loser = createCommand(t, "loser", { resources: ["r0", "r1"], key: "loser-key" });
        expectFailure(await adapter.execute(loser), "conflict");

        expect(await adapter.read.bookings.get({ tenantId: t, id: "loser" })).toBeNull();
        expect(await blockedFor(adapter, t, ["r0"])).toEqual([]);
        expect((await blockedFor(adapter, t, ["r1"])).map((range) => range.bookingId)).toEqual([
          "blocker",
        ]);
        expect(
          (await adapter.read.events.list({ tenantId: t, bookingId: "loser" })).events,
        ).toEqual([]);
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "loser-key" }),
        ).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.late-failure",
      suite: "commands",
      title: "a create that fails after earlier writes leaves nothing behind",
      async run({ adapter }) {
        const t = "late";
        await seedTenant(adapter, t, ["r0", "r1"]);
        expectOk(await adapter.execute(createCommand(t, "dup", { resources: ["r0"] })));

        // Same booking ID again, on another resource: allocation and claim writes may happen
        // before the duplicate is detected, and none of them may survive.
        const again = createCommand(t, "dup", {
          resources: ["r1"],
          start: 120,
          end: 150,
          key: "late-key",
        });
        let outcome: unknown;
        try {
          outcome = await adapter.execute(again);
        } catch (error) {
          expectSanitized(error);
          outcome = "threw";
        }
        if (outcome !== "threw") {
          expect(outcome).toMatchObject({ ok: false });
        }

        expect(await blockedFor(adapter, t, ["r1"])).toEqual([]);
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "late-key" }),
        ).toBeNull();
        const stored = await adapter.read.bookings.get({ tenantId: t, id: "dup" });
        expect(stored?.version).toBe(1);
        expect(
          (await adapter.read.events.list({ tenantId: t, bookingId: "dup" })).events,
        ).toHaveLength(1);
      },
    }),

    defineCase<Tx>({
      id: "R3.reader-never-sees-partial",
      suite: "commands",
      title: "a concurrent reader never sees half of a multi-resource booking",
      needs: ["concurrency"],
      async run({ adapter, rounds }) {
        const t = "reader";
        await seedTenant(adapter, t, ["r0", "r1"]);
        const writes = Math.min(rounds, 30);

        let writing = true;
        const writer = (async () => {
          try {
            for (let index = 0; index < writes; index++) {
              await adapter.execute(
                createCommand(t, `w${index}`, {
                  resources: ["r0", "r1"],
                  start: index * 30,
                  end: index * 30 + 30,
                }),
              );
            }
          } finally {
            writing = false;
          }
        })();

        const torn: string[] = [];
        const reader = (async () => {
          while (writing) {
            const blocked = await blockedFor(adapter, t, ["r0", "r1"]);
            const perBooking = new Map<string, number>();
            for (const range of blocked) {
              perBooking.set(range.bookingId, (perBooking.get(range.bookingId) ?? 0) + 1);
            }
            for (const [bookingId, count] of perBooking) {
              if (count !== 2) torn.push(`${bookingId}:${count}`);
            }
          }
        })();

        await Promise.all([writer, reader]);
        expect(torn).toEqual([]);
      },
    }),

    defineCase<Tx>({
      id: "R3.validation-sanitized",
      suite: "commands",
      title: "invalid commands throw sanitized BookingErrors and write nothing",
      async run({ adapter }) {
        const t = "invalid";
        await seedTenant(adapter, t);

        // The booked range is inverted, which no storage layer may accept.
        const invalid = createCommand(t, "bad", { start: 60, end: 30 });
        let thrown: unknown;
        try {
          const result = await adapter.execute(invalid);
          expect(result.ok, "an inverted range must not succeed").toBe(false);
        } catch (error) {
          thrown = error;
        }

        if (thrown !== undefined) {
          expect(thrown).toMatchObject({ name: "BookingError" });
          expectSanitized(thrown);
        }
        expect(await adapter.read.bookings.get({ tenantId: t, id: "bad" })).toBeNull();
      },
    }),
  ];
}
