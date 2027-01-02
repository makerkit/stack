import assert from "node:assert/strict";
import { campaignMessaging, defaultMessagingSchema } from "@makerkit/campaigns/messaging";
import { migrations } from "@makerkit/campaigns/postgres";
import { migrations as messaging } from "@makerkit/messaging/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock } from "@makerkit/stack-kit/testing";

// The production SQL, a disposable in-process database and a local sender.
const db = await createTestDatabase({ migrations });
const clock = fakeClock();
try {
  await migrate({ executor: db.executor, migrations: messaging, schema: defaultMessagingSchema });
  const engine = campaignMessaging(db.executor, {
    clock,
    capacity: { providerId: "notice-service", maxMessages: 10, windowMs: 60000, maxConcurrent: 2 },
    async check(tx, delivery) {
      const result = await tx.query<{ enabled: boolean }>(
        "SELECT enabled FROM consent WHERE tenant_id=$1 AND recipient_id=$2 FOR SHARE",
        [delivery.tenantId, delivery.recipientId],
      );
      return result.rows[0]?.enabled ? { action: "send" } : { action: "skip", reason: "OPT_OUT" };
    },
  });
  await db.executor.query(
    `CREATE TABLE consent(tenant_id text,recipient_id text,enabled boolean, PRIMARY KEY(tenant_id,recipient_id));
     INSERT INTO consent VALUES ('museum','phone',true), ('museum','tablet',true), ('museum','watch',true)`,
    [],
  );
  const museum = engine.forTenant("museum");
  const review = await museum.review({
    subjectId: "late-opening",
    content: { channel: "push", topic: "hours", payload: { announcement: "Doors open at noon." } },
    recipients: [
      { recipientId: "phone" },
      { recipientId: "tablet" },
      { recipientId: "watch" },
      { recipientId: "test-device", exclusion: "STAFF" },
    ],
    sendAt: new Date(+clock.now() + 60000),
    expiresAt: new Date(+clock.now() + 3600000),
  });
  assert.equal(review.total, 3);
  // A separate, explicitly authorized confirmation uses the reviewed IDs.
  const ref = { subjectId: review.subjectId, revision: review.revision };
  await db.executor.transaction((tx) => museum.inTransaction(tx).confirm(ref));
  await db.executor.query(
    "UPDATE consent SET enabled=false WHERE tenant_id=$1 AND recipient_id=$2",
    ["museum", "tablet"],
  );
  clock.advance(60000);
  await engine.run({
    limit: 3,
    concurrency: 1,
    async send(delivery) {
      if (delivery.recipientId === "watch") throw new Error("Acknowledgement lost");
      return { reference: { mailbox: "local", providerId: delivery.idempotencyKey } };
    },
  });
  const progress = await museum.get(ref);
  assert.equal(progress?.unknown, 1);
  assert.equal(progress?.skipped, 1);
  const { items } = await museum.recipients(ref);
  const phone = items.find((r) => r.recipientId === "phone")!;
  const watch = items.find((r) => r.recipientId === "watch")!;
  await museum.receipt({ reference: phone.reference!, status: "delivered" });
  // Simulated provider evidence confirms the watch request was accepted.
  await museum.reconcile({
    id: watch.messageId!,
    status: "sent",
    reference: { mailbox: "local", providerId: "watch-accepted" },
  });
  const final = await museum.get(ref);
  assert.equal(final?.accepted, 2);
  assert.equal(final?.delivered, 1);
  assert.equal(final?.unknown, 0);
  console.log({
    reviewed: review.total,
    excluded: review.excluded,
    processed: final.processed,
    accepted: final.accepted,
    delivered: final.delivered,
    skipped: final.skipped,
  });
} finally {
  await db.close();
}
