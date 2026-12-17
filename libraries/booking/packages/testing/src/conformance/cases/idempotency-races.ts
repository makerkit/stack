import { expect } from "vite-plus/test";
import type { BookingCommand } from "@makerkit/booking/adapter";
import {
  createCommand,
  describeOutcome,
  rescheduleCommand,
  seedTenant,
  statusCommand,
  tenantFor,
} from "../fixtures.ts";
import { assertRealConcurrency, raceAll, tally } from "../race.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, defineCase, expectOk } from "./helpers.ts";

const TWINS = 20;

export function idempotencyRaceCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R4.twins-create",
      suite: "idempotency-races",
      title: "20 simultaneous creates with one key make one booking and 19 replays",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;

        for (let round = 0; round < rounds; round++) {
          const t = tenantFor("twin-create", round);
          await seedTenant(adapter, t);
          const command = createCommand(t, "a", { key: "same-key" });

          const report = await raceAll(
            Array.from({ length: TWINS }, () => () => adapter.execute(command)),
          );
          assertRealConcurrency(context, TWINS, report);

          expect(tally(report.settled.map(describeOutcome)), `round ${round}`).toEqual({
            ok: 1,
            replayed: TWINS - 1,
          });
          const stored = await adapter.read.bookings.list({ tenantId: t, limit: 10 });
          expect(stored.items).toHaveLength(1);
          expect(
            (await adapter.read.events.list({ tenantId: t, bookingId: "a" })).events,
          ).toHaveLength(1);
        }
      },
    }),

    defineCase<Tx>({
      id: "R4.twins-reschedule-cancel",
      suite: "idempotency-races",
      title: "same-key reschedule and cancel twins take effect once",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;

        for (let round = 0; round < Math.min(rounds, 100); round++) {
          const t = tenantFor("twin-update", round);
          await seedTenant(adapter, t);
          expectOk(await adapter.execute(createCommand(t, "a", { start: 0, end: 30 })));
          expectOk(await adapter.execute(createCommand(t, "b", { start: 120, end: 150 })));

          const move = rescheduleCommand(t, "a", 1, 60, 90, { key: "move-key" });
          const cancel = statusCommand(t, "b", 1, "cancelled", "cancel-key");

          const report = await raceAll([
            ...Array.from({ length: TWINS / 2 }, () => () => adapter.execute(move)),
            ...Array.from({ length: TWINS / 2 }, () => () => adapter.execute(cancel)),
          ]);
          assertRealConcurrency(context, TWINS, report);

          expect(tally(report.settled.map(describeOutcome)), `round ${round}`).toEqual({
            ok: 2,
            replayed: TWINS - 2,
          });
          expect(await adapter.read.bookings.get({ tenantId: t, id: "a" })).toMatchObject({
            version: 2,
          });
          expect(await adapter.read.bookings.get({ tenantId: t, id: "b" })).toMatchObject({
            version: 2,
            status: "cancelled",
          });
        }
      },
    }),

    defineCase<Tx>({
      id: "R1.opposite-order-no-deadlock",
      suite: "idempotency-races",
      title: "C39/D7 multi-resource creates in opposite resource orders never deadlock",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;

        for (let round = 0; round < rounds; round++) {
          const t = tenantFor("order", round);
          await seedTenant(adapter, t, ["r0", "r1", "r2"]);

          const orders = [
            ["r0", "r1", "r2"],
            ["r2", "r1", "r0"],
            ["r1", "r2", "r0"],
            ["r2", "r0", "r1"],
          ];
          const commands = Array.from({ length: TWINS }, (_, index) =>
            createCommand(t, `o${index}`, {
              resources: orders[index % orders.length]!,
              key: `ok${index}`,
            }),
          );

          const report = await raceAll(commands.map((command) => () => adapter.execute(command)));
          assertRealConcurrency(context, TWINS, report);

          // A thrown deadlock or retry-exhausted error would show up as throw:*.
          expect(tally(report.settled.map(describeOutcome)), `round ${round}`).toEqual({
            ok: 1,
            conflict: TWINS - 1,
          });
        }
      },
    }),

    defineCase<Tx>({
      id: "R2.reactivation-pile-up",
      suite: "idempotency-races",
      title: "N7 reactivation, creates and reschedules fight for one slot; one blocking winner",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;

        for (let round = 0; round < Math.min(rounds, 100); round++) {
          const t = tenantFor("pile", round);
          await seedTenant(adapter, t, ["r0", "r1"]);

          // "old" is cancelled and wants its slot back; "m0".."m3" want to move into it.
          expectOk(await adapter.execute(createCommand(t, "old", { resources: ["r0", "r1"] })));
          expectOk(await adapter.execute(statusCommand(t, "old", 1, "cancelled")));
          for (let index = 0; index < 4; index++) {
            const start = 120 + index * 60;
            expectOk(
              await adapter.execute(
                createCommand(t, `m${index}`, { resources: ["r0", "r1"], start, end: start + 30 }),
              ),
            );
          }

          const commands: BookingCommand[] = [statusCommand(t, "old", 2, "confirmed")];
          for (let index = 0; index < 4; index++) {
            commands.push(
              rescheduleCommand(t, `m${index}`, 1, 0, 30, {
                resources: index % 2 ? ["r1", "r0"] : ["r0", "r1"],
              }),
            );
          }
          for (let index = 0; index < 5; index++) {
            commands.push(
              createCommand(t, `n${index}`, {
                resources: index % 2 ? ["r1", "r0"] : ["r0", "r1"],
                key: `n${index}`,
              }),
            );
          }

          // Rotate the start so the reactivation is not always first in line.
          const turn = round % commands.length;
          const rotated = [...commands.slice(turn), ...commands.slice(0, turn)];

          const report = await raceAll(rotated.map((command) => () => adapter.execute(command)));
          assertRealConcurrency(context, commands.length, report);

          const outcomes = report.settled.map(describeOutcome);
          expect(tally(outcomes), `round ${round}`).toEqual({
            ok: 1,
            conflict: commands.length - 1,
          });

          // Whoever won owns the slot on both resources; nobody holds half of it.
          const inSlot = (await blockedFor(adapter, t, ["r0", "r1"])).filter(
            (range) => range.startMs === Date.parse("2030-01-07T09:00:00.000Z"),
          );
          expect(inSlot).toHaveLength(2);
          expect(new Set(inSlot.map((range) => range.bookingId)).size).toBe(1);
        }
      },
    }),
  ];
}
