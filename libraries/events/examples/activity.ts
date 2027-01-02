import { createTestEvents } from "@makerkit/events/testing";
import type { JsonObject } from "@makerkit/stack-kit";

const demo = await createTestEvents({
  definitions: {
    "trial.started": {
      1: (data: JsonObject) => {
        if (typeof data.plan !== "string") throw new Error("Expected plan ID.");
        return { plan: data.plan };
      },
    },
  },
  enqueueLive: async ({ tx, event }) => {
    await tx.query("insert into local_outbox values ($1,$2,$3)", [
      event.tenantId,
      event.source,
      event.eventId,
    ]);
  },
});
try {
  await demo.executor.query(
    "create table local_outbox(tenant_id text,source text,event_id text, primary key(tenant_id,source,event_id))",
    [],
  );
  const events = demo.events.forTenant("workspace");
  const trial = {
    eventId: "trial-7",
    subjectId: "account-1",
    source: "billing",
    type: "trial.started",
    version: 1,
    occurredAt: demo.clock.now(),
    data: { plan: "team" },
  } as const;
  await demo.executor.transaction(async (tx) => {
    await events.inTransaction(tx).ingest([trial, trial], { mode: "live" });
  });
  await events.ingest([{ ...trial, eventId: "imported-trial" }], { mode: "backfill" });
  demo.clock.advance(100);
  await events.correct({ ...trial, expectedRevision: 1, data: { plan: "business" } });
  const { rows } = await demo.executor.query("select * from local_outbox", []);
  const current = await events.list();
  const revisions = await events.replay();
  if (rows.length !== 1 || current.items.length !== 2 || revisions.items.length !== 3) {
    throw new Error("Expected one outbox item, two events and three retained revisions.");
  }
} finally {
  await demo.close();
}
