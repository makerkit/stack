import { expect } from "vite-plus/test";
import type { BookingCommand } from "@makerkit/booking/adapter";
import {
  createCommand,
  describeOutcome,
  rescheduleCommand,
  seedTenant,
  tenantFor,
} from "../fixtures.ts";
import { assertRealConcurrency, raceAll, tally } from "../race.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, defineCase, expectOk } from "./helpers.ts";

const CONTENDERS = 20;

/** Contenders that all overlap each other, in one of three shapes by round. */
function overlappingCreates(tenantId: string, round: number): BookingCommand[] {
  const commands: BookingCommand[] = [];

  for (let index = 0; index < CONTENDERS; index++) {
    const id = `c${index}`;
    const key = `k${index}`;

    if (round % 3 === 0) {
      // Plain overlap, staggered starts.
      const start = (index % 6) * 5;
      commands.push(createCommand(tenantId, id, { key, start, end: start + 30 }));
    } else if (round % 3 === 1) {
      // Buffer-only overlap: the booked ranges of A and B only touch, the buffers collide.
      const isA = index % 2 === 0;
      commands.push(
        isA
          ? createCommand(tenantId, id, { key, start: 0, end: 30, bufferAfter: 15 })
          : createCommand(tenantId, id, { key, start: 30, end: 60 }),
      );
    } else {
      // Two resources claimed in opposite orders, which would deadlock without lock ordering.
      const resources = index % 2 === 0 ? ["r0", "r1"] : ["r1", "r0"];
      commands.push(createCommand(tenantId, id, { key, resources, start: 0, end: 30 }));
    }
  }

  return commands;
}

export function raceCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R1.N5",
      suite: "races",
      title: "N5: 20 contenders for one slot, exactly one winner, 19 conflicts",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;

        for (let round = 0; round < rounds; round++) {
          const t = tenantFor("n5", round);
          await seedTenant(adapter, t, ["r0", "r1"]);
          const commands = overlappingCreates(t, round);

          const report = await raceAll(commands.map((command) => () => adapter.execute(command)));
          assertRealConcurrency(context, CONTENDERS, report);

          const outcomes = report.settled.map(describeOutcome);
          expect(tally(outcomes), `round ${round}`).toEqual({
            ok: 1,
            conflict: CONTENDERS - 1,
          });

          // Exactly the winner's allocations block; nobody else left a partial range.
          const winnerIndex = outcomes.indexOf("ok");
          const winnerId = `c${winnerIndex}`;
          const blocked = await blockedFor(adapter, t, ["r0", "r1"]);
          expect(new Set(blocked.map((range) => range.bookingId))).toEqual(new Set([winnerId]));

          const stored = await adapter.read.bookings.list({ tenantId: t, limit: 100 });
          expect(stored.items.map((booking) => booking.id)).toEqual([winnerId]);
        }
      },
    }),

    defineCase<Tx>({
      id: "R1.reschedule-race",
      suite: "races",
      title: "many bookings rescheduled into one free slot have exactly one winner",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;
        const movers = 10;

        for (let round = 0; round < rounds; round++) {
          const t = tenantFor("move", round);
          await seedTenant(adapter, t);

          // Disjoint homes, one contested destination.
          for (let index = 0; index < movers; index++) {
            const start = index * 60;
            expectOk(
              await adapter.execute(createCommand(t, `m${index}`, { start, end: start + 30 })),
            );
          }

          const destination = 1_000;
          const report = await raceAll(
            Array.from(
              { length: movers },
              (_, index) => () =>
                adapter.execute(
                  rescheduleCommand(t, `m${index}`, 1, destination, destination + 30, {
                    key: `move-${index}`,
                  }),
                ),
            ),
          );
          assertRealConcurrency(context, movers, report);

          const outcomes = report.settled.map(describeOutcome);
          expect(tally(outcomes), `round ${round}`).toEqual({ ok: 1, conflict: movers - 1 });

          const inSlot = (await blockedFor(adapter, t, ["r0"])).filter(
            (range) =>
              range.startMs === Date.parse("2030-01-07T09:00:00.000Z") + destination * 60_000,
          );
          expect(inSlot).toHaveLength(1);
        }
      },
    }),

    defineCase<Tx>({
      id: "R5.tenant-race",
      suite: "races",
      title: "the same resource and slot raced in different tenants never conflicts",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;
        const tenants = 10;

        for (let round = 0; round < Math.min(rounds, 50); round++) {
          const ids = Array.from({ length: tenants }, (_, index) => tenantFor(`tr${index}`, round));
          for (const t of ids) await seedTenant(adapter, t);

          const report = await raceAll(
            ids.map((t) => () => adapter.execute(createCommand(t, "same-id", { key: "same-key" }))),
          );
          assertRealConcurrency(context, tenants, report);

          expect(tally(report.settled.map(describeOutcome)), `round ${round}`).toEqual({
            ok: tenants,
          });
        }
      },
    }),

    defineCase<Tx>({
      id: "R1.losers-are-sanitized",
      suite: "races",
      title: "losers get plain conflict results, never thrown or driver-shaped errors",
      needs: ["concurrency"],
      async run(context) {
        const { adapter } = context;
        const t = tenantFor("sanitized");
        await seedTenant(adapter, t, ["r0", "r1"]);

        const report = await raceAll(
          overlappingCreates(t, 2).map((command) => () => adapter.execute(command)),
        );

        for (const settled of report.settled) {
          expect(settled.status, "a loser threw instead of returning a result").toBe("fulfilled");
          if (settled.status === "fulfilled" && !settled.value.ok) {
            expect(settled.value).toEqual({ ok: false, reason: "conflict" });
          }
        }
      },
    }),
  ];
}
