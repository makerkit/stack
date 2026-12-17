import { expect } from "vite-plus/test";
import {
  createCommand,
  rescheduleCommand,
  resourceCommand,
  seedTenant,
  statusCommand,
} from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, defineCase, expectOk } from "./helpers.ts";

export function tenancyCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R5.reads",
      suite: "tenancy",
      title: "every read returns nothing for another tenant's data",
      async run({ adapter }) {
        await seedTenant(adapter, "owner", ["r0", "r1"]);
        expectOk(
          await adapter.execute(createCommand("owner", "a", { key: "k", resources: ["r0", "r1"] })),
        );
        await adapter.execute({
          type: "schedule.upsert",
          tenantId: "owner",
          schedule: {
            id: "s0",
            tenantId: "owner",
            name: "Hours",
            resourceId: null,
            timeZone: "UTC",
            rules: [],
            overrides: [],
            createdAt: "2030-01-01T00:00:00.123Z",
            updatedAt: "2030-01-01T00:00:00.123Z",
          },
        });

        const other = "intruder";
        const reads = adapter.read;

        expect(await reads.resources.get({ tenantId: other, id: "r0" })).toBeNull();
        expect((await reads.resources.list({ tenantId: other, limit: 10 })).items).toEqual([]);
        expect(await reads.schedules.get({ tenantId: other, id: "s0" })).toBeNull();
        expect((await reads.schedules.list({ tenantId: other, limit: 10 })).items).toEqual([]);
        expect(await reads.bookingTypes.get({ tenantId: other, id: "bt" })).toBeNull();
        expect((await reads.bookingTypes.list({ tenantId: other, limit: 10 })).items).toEqual([]);
        expect(await reads.bookings.get({ tenantId: other, id: "a" })).toBeNull();
        expect((await reads.bookings.list({ tenantId: other, limit: 10 })).items).toEqual([]);
        expect(await blockedFor(adapter, other, ["r0", "r1"])).toEqual([]);
        expect((await reads.events.list({ tenantId: other, bookingId: "a" })).events).toEqual([]);
        expect(
          await reads.idempotency.find({ tenantId: other, scope: "create", key: "k" }),
        ).toBeNull();

        // The owner still sees everything.
        expect(await reads.bookings.get({ tenantId: "owner", id: "a" })).not.toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R5.same-ids",
      suite: "tenancy",
      title: "the same resource, type and booking IDs live independently in two tenants",
      async run({ adapter }) {
        await seedTenant(adapter, "one");
        await seedTenant(adapter, "two");

        expectOk(await adapter.execute(createCommand("one", "a")), "a");
        // Same ID, same slot, same resource ID: a different tenant never conflicts.
        expectOk(await adapter.execute(createCommand("two", "a")), "a");

        expect(await blockedFor(adapter, "one", ["r0"])).toHaveLength(1);
        expect(await blockedFor(adapter, "two", ["r0"])).toHaveLength(1);
      },
    }),

    defineCase<Tx>({
      id: "R5.cross-tenant-commands",
      suite: "tenancy",
      title: "commands cannot reference or modify another tenant's rows",
      async run({ adapter }) {
        await seedTenant(adapter, "victim", ["r0"]);
        expectOk(await adapter.execute(createCommand("victim", "v", { start: 0, end: 30 })));
        // The attacker has resource r0 but no booking type "bt".
        await adapter.execute(resourceCommand("attacker", "r0"));

        const attempts = [
          // A booking in the attacker's tenant pointing at the victim's booking type.
          createCommand("attacker", "x"),
          // Mutating the victim's booking by ID from the attacker's tenant.
          rescheduleCommand("attacker", "v", 1, 60, 90),
          statusCommand("attacker", "v", 1, "cancelled"),
        ];

        for (const command of attempts) {
          let succeeded: boolean;
          try {
            const result = await adapter.execute(command);
            succeeded = result.ok;
          } catch {
            succeeded = false;
          }
          expect(succeeded, `${command.type} crossed a tenant boundary`).toBe(false);
        }

        const victim = await adapter.read.bookings.get({ tenantId: "victim", id: "v" });
        expect(victim).toMatchObject({ version: 1, status: "confirmed" });
        expect(await adapter.read.bookings.get({ tenantId: "attacker", id: "x" })).toBeNull();
        expect(await blockedFor(adapter, "attacker", ["r0"])).toEqual([]);
      },
    }),

    defineCase<Tx>({
      id: "R5.purge-scope",
      suite: "tenancy",
      title: "a future purge cutoff cannot remove live keys from either tenant",
      async run({ adapter }) {
        await seedTenant(adapter, "p1");
        await seedTenant(adapter, "p2");
        const a = createCommand("p1", "a", { key: "k" });
        const b = createCommand("p2", "a", { key: "k" });
        for (const command of [a, b]) {
          if (command.idempotency) command.idempotency.expiresAt = "2030-01-01T00:00:00.000Z";
          expectOk(await adapter.execute(command));
        }

        const purged = await adapter.execute({
          type: "idempotency.purgeExpired",
          tenantId: "p1",
          before: "2031-01-01T00:00:00.000Z",
        });
        expect(purged).toMatchObject({ ok: true, affected: 0 });

        expect(
          await adapter.read.idempotency.find({ tenantId: "p2", scope: "create", key: "k" }),
        ).not.toBeNull();
        expect(
          await adapter.read.idempotency.find({ tenantId: "p1", scope: "create", key: "k" }),
        ).not.toBeNull();
      },
    }),
  ];
}
