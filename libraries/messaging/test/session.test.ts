import { withSerializedSavepoint } from "@makerkit/stack-kit/sql";
import { expect, test } from "vite-plus/test";
import { createMessaging } from "../src/index.ts";
import { postgresMessagingStore } from "../src/postgres.ts";
import { createTestMessaging } from "../src/testing.ts";

const reminder = {
  recipientId: "patient",
  subject: "appointment/42",
  key: "original",
  topic: "reminder",
  channel: "sms",
  payload: {},
};

test.each(["inTransaction", "transaction store"] as const)(
  "%s preserves a successful replacement when a sibling savepoint rolls back",
  async (mode) => {
    const db = await createTestMessaging();
    try {
      const messages = db.messaging.forTenant("clinic");
      const original = await messages.publish(reminder);
      await db.executor.transaction(async (tx) => {
        // Another Stack operation is doing work in its own savepoint on this connection.
        const entered = Promise.withResolvers<void>();
        const rollback = withSerializedSavepoint(tx, async (inner) => {
          const nested = messages.inTransaction(inner);
          await nested.publish({ ...reminder, key: "temporary" });
          entered.resolve();
          await nested.list({ subject: reminder.subject });
          throw new Error("abort sibling");
        });
        const aborted = expect(rollback).rejects.toThrow("abort sibling");
        await Promise.race([entered.promise, rollback]);

        const outer =
          mode === "inTransaction"
            ? messages.inTransaction(tx)
            : createMessaging({ store: postgresMessagingStore(tx) }).forTenant("clinic");
        const [, cancellation, replacement, before] = await Promise.all([
          aborted,
          outer.cancel({ id: original.id }),
          outer.publish({ ...reminder, key: "replacement" }),
          outer.list({ subject: reminder.subject }),
        ]);
        expect(cancellation.cancelled).toBe(1);
        expect(replacement.status).toBe("published");
        expect
          .soft(before.items.map((item) => item.key).sort())
          .toEqual(["original", "replacement"]);
      });

      const { items } = await messages.list({ subject: reminder.subject });
      expect(items).toHaveLength(2);
      expect(Object.fromEntries(items.map((item) => [item.key, item.status]))).toEqual({
        original: "cancelled",
        replacement: "pending",
      });
    } finally {
      await db.close();
    }
  },
);

test("a malformed transaction capability cannot claim work or reach the provider", async () => {
  const db = await createTestMessaging();
  try {
    const messages = db.messaging.forTenant("clinic");
    await messages.publish(reminder);
    const store = postgresMessagingStore({
      query: db.executor.query.bind(db.executor),
      // @ts-expect-error A JavaScript wrapper advertises a capability instead of implementing it.
      transaction: true,
    });
    const worker = createMessaging({ store });
    let submitted = false;
    await expect(
      worker.deliverNext(async () => {
        submitted = true;
        return { reference: { mailbox: "support", providerId: "1" } };
      }),
    ).rejects.toMatchObject({ code: "ROOT_STORE_REQUIRED" });
    expect(submitted).toBe(false);
    expect((await messages.list({ subject: reminder.subject })).items).toMatchObject([
      { status: "pending", attempts: 0 },
    ]);
  } finally {
    await db.close();
  }
});
