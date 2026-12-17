import { expect } from "vite-plus/test";
import { createCommand, seedTenant } from "../fixtures.ts";
import type { ConformanceCase } from "../types.ts";
import { blockedFor, defineCase, expectFailure, expectOk } from "./helpers.ts";

export function transactionCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    defineCase<Tx>({
      id: "R3.joined-savepoint",
      suite: "transactions",
      title: "a conflict inside a caller transaction rolls back only that command",
      needs: ["joinTransaction", "ownedTransaction"],
      async run({ adapter }) {
        const t = "savepoint";
        await seedTenant(adapter, t);
        expectOk(await adapter.execute(createCommand(t, "blocker", { start: 60, end: 90 })));

        await adapter.transaction!(async (transaction) => {
          expectOk(
            await adapter.execute(createCommand(t, "first", { start: 0, end: 30 }), {
              transaction,
            }),
          );

          // The loser's partial writes are undone by its savepoint; "first" survives.
          expectFailure(
            await adapter.execute(
              createCommand(t, "loser", { start: 60, end: 90, key: "loser-key" }),
              { transaction },
            ),
            "conflict",
          );

          // The transaction stays usable and sees its own writes.
          expectOk(
            await adapter.execute(createCommand(t, "second", { start: 120, end: 150 }), {
              transaction,
            }),
          );
          expect(
            await adapter.read.bookings.get({ tenantId: t, id: "first" }, { transaction }),
          ).not.toBeNull();
        });

        expect(await adapter.read.bookings.get({ tenantId: t, id: "first" })).not.toBeNull();
        expect(await adapter.read.bookings.get({ tenantId: t, id: "second" })).not.toBeNull();
        expect(await adapter.read.bookings.get({ tenantId: t, id: "loser" })).toBeNull();
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "loser-key" }),
        ).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.owned-rollback",
      suite: "transactions",
      title: "a failing callback rolls back every write and propagates its own error",
      needs: ["joinTransaction", "ownedTransaction"],
      async run({ adapter }) {
        const t = "owned";
        await seedTenant(adapter, t);
        const boom = new Error("application failure");

        await expect(
          adapter.transaction!(async (transaction) => {
            expectOk(await adapter.execute(createCommand(t, "a", { key: "k" }), { transaction }));
            throw boom;
          }),
        ).rejects.toBe(boom);

        expect(await adapter.read.bookings.get({ tenantId: t, id: "a" })).toBeNull();
        expect(await blockedFor(adapter, t, ["r0"])).toEqual([]);
        expect(
          await adapter.read.idempotency.find({ tenantId: t, scope: "create", key: "k" }),
        ).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.uncommitted-isolation",
      suite: "transactions",
      title: "uncommitted writes are visible inside the transaction only",
      needs: ["joinTransaction", "ownedTransaction", "concurrency"],
      async run({ adapter }) {
        const t = "visibility";
        await seedTenant(adapter, t);

        await adapter.transaction!(async (transaction) => {
          expectOk(await adapter.execute(createCommand(t, "a"), { transaction }));
          expect(
            await adapter.read.bookings.get({ tenantId: t, id: "a" }, { transaction }),
          ).not.toBeNull();
          expect(await adapter.read.bookings.get({ tenantId: t, id: "a" })).toBeNull();
        });

        expect(await adapter.read.bookings.get({ tenantId: t, id: "a" })).not.toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.handle-expires",
      suite: "transactions",
      title: "a transaction handle is rejected after its callback settles",
      needs: ["joinTransaction", "ownedTransaction"],
      async run({ adapter }) {
        const t = "expired-handle";
        await seedTenant(adapter, t);
        let leaked: Tx | undefined;

        await adapter.transaction!(async (transaction) => {
          leaked = transaction;
          expectOk(await adapter.execute(createCommand(t, "a"), { transaction }));
        });

        await expect(
          adapter.execute(createCommand(t, "b", { start: 60, end: 90 }), {
            transaction: leaked as Tx,
          }),
        ).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_transaction" },
        });
        expect(await adapter.read.bookings.get({ tenantId: t, id: "b" })).toBeNull();
      },
    }),

    defineCase<Tx>({
      id: "R3.no-join-capability",
      suite: "transactions",
      title: "an adapter without joinTransaction rejects handles with transaction_unsupported",
      async run({ adapter }) {
        // Adapters that can join are covered by the cases above.
        if (adapter.capabilities.joinTransaction) return;

        await expect(
          adapter.execute(createCommand("unsupported", "a"), { transaction: {} as Tx }),
        ).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "transaction_unsupported" },
        });
      },
    }),
  ];
}
