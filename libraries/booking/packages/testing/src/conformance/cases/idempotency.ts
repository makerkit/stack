import { expect } from "vite-plus/test";
import { claim, createCommand, seedTenant } from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import { defineCase, expectFailure, expectOk } from "./helpers.ts";

export function idempotencyCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R4.replay",
      suite: "idempotency",
      title: "an identical retry is a replay with the same booking and no new writes",
      async run({ adapter }) {
        const t = "replay";
        await seedTenant(adapter, t);
        const command = createCommand(t, "a", { key: "k1" });

        expectOk(await adapter.execute(command), "a");
        const retry = await adapter.execute(command);
        expect(retry).toMatchObject({ ok: true, replayed: true, bookingId: "a" });

        expect(
          (await adapter.read.events.list({ tenantId: t, bookingId: "a" })).events,
        ).toHaveLength(1);
        const record = await adapter.read.idempotency.find({
          tenantId: t,
          scope: "create",
          key: "k1",
        });
        expect(record).toMatchObject({ key: "k1", requestHash: "hash:k1", bookingId: "a" });
      },
    }),

    defineCase<Tx>({
      id: "R4.payload-mismatch",
      suite: "idempotency",
      title: "the same key with a different payload is idempotency_mismatch",
      async run({ adapter }) {
        const t = "mismatch";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "a", { key: "k1", hash: "h1" })));

        expectFailure(
          await adapter.execute(
            createCommand(t, "b", { key: "k1", hash: "h2", start: 60, end: 90 }),
          ),
          "idempotency_mismatch",
        );
        expect(await adapter.read.bookings.get({ tenantId: t, id: "b" })).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R4.scoping",
      suite: "idempotency",
      title: "keys are independent across tenants and across scopes",
      async run({ adapter }) {
        await seedTenant(adapter, "scope-a");
        await seedTenant(adapter, "scope-b");

        expectOk(await adapter.execute(createCommand("scope-a", "a", { key: "shared" })), "a");
        // Same key, other tenant: a fresh claim, not a replay.
        expectOk(await adapter.execute(createCommand("scope-b", "a", { key: "shared" })), "a");

        // Same key, same tenant, different scope: also independent.
        const other = createCommand("scope-a", "c", { key: "shared", start: 60, end: 90 });
        other.idempotency = claim("shared", "hash:shared", "other-scope");
        expectOk(await adapter.execute(other), "c");

        expect(
          await adapter.read.idempotency.find({
            tenantId: "scope-b",
            scope: "create",
            key: "shared",
          }),
        ).toMatchObject({ bookingId: "a" });
      },
    }),

    defineCase<Tx>({
      id: "R4.expiry",
      suite: "idempotency",
      title: "an expired key is replaced and purgeExpired uses an inclusive cutoff",
      async run({ adapter }) {
        const t = "expiry";
        await seedTenant(adapter, t);

        // Already expired: the next command with this key claims it afresh.
        // A claim that is already expired is rejected, so expiry can only be observed on the
        // real clock. This is the suite's one wall-clock wait; the margins absorb clock skew.
        const issuedAt = new Date().toISOString();
        const expired = createCommand(t, "a", { key: "old" });
        expired.booking.createdAt = issuedAt;
        expired.booking.updatedAt = issuedAt;
        expired.event.at = issuedAt;
        if (expired.idempotency) {
          expired.idempotency.expiresAt = new Date(Date.now() + 2_000).toISOString();
        }
        expectOk(await adapter.execute(expired), "a");
        // Give a second key the same deadline and keep one live for the purge check.
        const edge = createCommand(t, "c", { key: "edge", start: 120, end: 150 });
        edge.booking.createdAt = issuedAt;
        edge.booking.updatedAt = issuedAt;
        edge.event.at = issuedAt;
        edge.idempotency!.expiresAt = expired.idempotency!.expiresAt;
        expectOk(await adapter.execute(edge));
        const later = createCommand(t, "d", { key: "later", start: 180, end: 210 });
        expectOk(await adapter.execute(later));
        await new Promise((resolve) => setTimeout(resolve, 2_600));
        expectOk(
          await adapter.execute(createCommand(t, "b", { key: "old", start: 60, end: 90 })),
          "b",
        );

        const purged = await adapter.execute({
          type: "idempotency.purgeExpired",
          tenantId: t,
          before: edge.idempotency!.expiresAt,
        });
        expect(purged).toMatchObject({ ok: true, affected: 1 });
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "edge" }),
        ).toBeNull();
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "later" }),
        ).not.toBeNull();
      },
    }),
  ];
}
