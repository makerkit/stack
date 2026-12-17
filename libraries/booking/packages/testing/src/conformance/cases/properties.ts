import fc from "fast-check";
import { expect } from "vite-plus/test";
import { memoryAdapter } from "@makerkit/booking/memory";
import type { ConformanceCase } from "../types.ts";
import { isBookingError } from "@makerkit/booking";
import { createCommand, describeOutcome, rescheduleCommand, seedTenant } from "../fixtures.ts";
import { raceAll, assertRealConcurrency } from "../race.ts";
import { applyOp, arbOps, setupRun, slotInstant } from "../properties/ops.ts";
import { runAgainstModel } from "../properties/model.ts";
import { blockedFor, defineCase } from "./helpers.ts";

/** fast-check settings: runs follow the rounds option, and FC_SEED reproduces a failure. */
function fcParameters(rounds: number): fc.Parameters<unknown> {
  const fromEnv = Number(process.env.FC_NUM_RUNS);
  const seed = process.env.FC_SEED === undefined ? {} : { seed: Number(process.env.FC_SEED) };
  return {
    numRuns: Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : rounds,
    ...seed,
  };
}

let runCounter = 0;
function nextTenant(label: string): string {
  return `${label}-${process.pid}-${runCounter++}`;
}

export function propertyCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "P20",
      suite: "properties",
      title: "model-based: random create/cancel/reschedule/list sequences match a naive model",
      async run({ adapter, rounds }) {
        await fc.assert(
          fc.asyncProperty(arbOps(25), async (ops) => {
            // Tenants isolate runs, so one adapter serves every generated sequence.
            const tenantId = nextTenant("p20");
            const run = await setupRun(adapter, tenantId);
            await runAgainstModel(adapter, tenantId, run, ops, applyOp);
          }),
          fcParameters(rounds),
        );
      },
    }),

    defineCase<Tx>({
      id: "P21",
      suite: "properties",
      title: "differential: the same sequences give identical results as the memory reference",
      async run({ adapter, rounds }) {
        const reference = memoryAdapter();

        await fc.assert(
          fc.asyncProperty(arbOps(25), async (ops) => {
            const tenantId = nextTenant("p21");
            const target = await setupRun(adapter, tenantId);
            const expected = await setupRun(reference, tenantId);

            for (const [step, op] of ops.entries()) {
              const actual = await applyOp(target, op);
              const wanted = await applyOp(expected, op);
              expect(actual, `step ${step}: ${JSON.stringify(op)}`).toEqual(wanted);
            }

            const range = { startMs: 0, endMs: Date.parse("2100-01-01T00:00:00.000Z") };
            const input = { tenantId, resourceIds: ["r0", "r1"], range };
            expect(await adapter.read.bookings.findBlocking(input)).toEqual(
              await reference.read.bookings.findBlocking(input),
            );
            const listed = await adapter.read.bookings.list({ tenantId, limit: 100 });
            const wantedList = await reference.read.bookings.list({ tenantId, limit: 100 });
            expect(listed.items.map(({ updatedAt: _a, createdAt: _b, ...rest }) => rest)).toEqual(
              wantedList.items.map(({ updatedAt: _a, createdAt: _b, ...rest }) => rest),
            );
          }),
          fcParameters(rounds),
        );
      },
    }),

    defineCase<Tx>({
      id: "P22",
      suite: "properties",
      title:
        "concurrent batches of 2-20 creates and reschedules keep exclusion and map every failure",
      needs: ["concurrency"],
      async run(context) {
        const { adapter, rounds } = context;
        const resources = ["r0", "r1", "r2"];

        const arbMember = fc.oneof(
          fc.record({
            kind: fc.constant("create" as const),
            order: fc.shuffledSubarray(resources, { minLength: 1, maxLength: 3 }),
            start: fc.integer({ min: 0, max: 6 }).map((step) => step * 15),
            length: fc.constantFrom(30, 45),
          }),
          fc.record({
            kind: fc.constant("move" as const),
            mover: fc.integer({ min: 0, max: 2 }),
            start: fc.integer({ min: 0, max: 6 }).map((step) => step * 15),
          }),
        );

        await fc.assert(
          fc.asyncProperty(fc.array(arbMember, { minLength: 2, maxLength: 20 }), async (batch) => {
            const t = nextTenant("p22");
            await seedTenant(adapter, t, resources);
            // Three single-resource bookings far from the contested window can be moved into it.
            for (const [index, resource] of resources.entries()) {
              await adapter.execute(
                createCommand(t, `m${index}`, {
                  resources: [resource],
                  start: 600 + index * 60,
                  end: 630 + index * 60,
                }),
              );
            }

            const commands = batch.map((member, index) =>
              member.kind === "create"
                ? createCommand(t, `c${index}`, {
                    resources: member.order,
                    start: member.start,
                    end: member.start + member.length,
                    key: `k${index}`,
                  })
                : rescheduleCommand(t, `m${member.mover}`, 1, member.start, member.start + 30, {
                    resources: [resources[member.mover]!],
                    key: `mv${index}`,
                  }),
            );

            const report = await raceAll(commands.map((command) => () => adapter.execute(command)));
            assertRealConcurrency(context, commands.length, report);

            // Every failure is a mapped result: no thrown 23P01/40P01, no retry exhaustion.
            const outcomes = report.settled.map(describeOutcome);
            for (const outcome of outcomes) {
              expect(["ok", "conflict", "version_mismatch"]).toContain(outcome);
            }

            // I2: no two blocked ranges overlap on one resource.
            const blocked = await blockedFor(adapter, t, resources);
            for (const resource of resources) {
              const ranges = blocked
                .filter((range) => range.resourceId === resource)
                .sort((a, b) => a.startMs - b.startMs);
              for (let index = 1; index < ranges.length; index++) {
                expect(ranges[index]!.startMs).toBeGreaterThanOrEqual(ranges[index - 1]!.endMs);
              }
            }

            // Every success is really stored.
            for (const [index, outcome] of outcomes.entries()) {
              const member = batch[index]!;
              if (outcome !== "ok" || member.kind !== "create") continue;
              expect(
                await adapter.read.bookings.get({ tenantId: t, id: `c${index}` }),
              ).not.toBeNull();
            }
          }),
          fcParameters(Math.min(rounds, 100)),
        );
      },
    }),

    defineCase<Tx>({
      id: "P23",
      suite: "properties",
      title:
        "idempotency: replays return the same booking; a mutated payload is IDEMPOTENCY_KEY_REUSED",
      async run({ adapter, rounds }) {
        const arbStep = fc.record({
          resource: fc.constantFrom("r0" as const, "r1" as const),
          slot: fc.integer({ min: 0, max: 26 }),
          other: fc.integer({ min: 0, max: 26 }),
          moveTo: fc.integer({ min: 0, max: 26 }),
        });

        await fc.assert(
          fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 6 }), async (steps) => {
            const t = nextTenant("p23");
            const { client } = await setupRun(adapter, t);

            for (const [index, step] of steps.entries()) {
              const base = {
                bookingTypeId: `visit-${step.resource}`,
                resourceId: step.resource,
                attendees: [{ name: "Guest", email: "guest@example.test" }],
                idempotencyKey: `create-${index}`,
              };

              let created;
              try {
                created = await client.bookings.create({
                  ...base,
                  startsAt: slotInstant(step.slot),
                });
              } catch (error) {
                if (isBookingError(error) && error.code === "SLOT_UNAVAILABLE") continue;
                throw error;
              }

              // Same key and payload: the same booking, same version.
              const replay = await client.bookings.create({
                ...base,
                startsAt: slotInstant(step.slot),
              });
              expect(replay).toEqual(created);

              // Same key, different payload.
              if (step.other !== step.slot) {
                await expect(
                  client.bookings.create({ ...base, startsAt: slotInstant(step.other) }),
                ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
              }

              // The same rules for a reschedule.
              if (step.moveTo === step.slot) continue;
              let moved;
              try {
                moved = await client.bookings.reschedule({
                  id: created.id,
                  startsAt: slotInstant(step.moveTo),
                  idempotencyKey: `move-${index}`,
                });
              } catch (error) {
                if (isBookingError(error) && error.code === "SLOT_UNAVAILABLE") continue;
                throw error;
              }
              expect(
                await client.bookings.reschedule({
                  id: created.id,
                  startsAt: slotInstant(step.moveTo),
                  idempotencyKey: `move-${index}`,
                }),
              ).toEqual(moved);
              await expect(
                client.bookings.reschedule({
                  id: created.id,
                  startsAt: slotInstant((step.moveTo + 1) % 27),
                  idempotencyKey: `move-${index}`,
                }),
              ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
            }
          }),
          fcParameters(rounds),
        );
      },
    }),
  ];
}
