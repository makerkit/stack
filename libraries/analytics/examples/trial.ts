import { createTestEvents } from "@makerkit/events/testing";
import { createAnalytics, defineExperiment, assignVariant } from "@makerkit/analytics";
import type { JsonObject } from "@makerkit/stack-kit";

const identity = (data: JsonObject) => data;
const demo = await createTestEvents({
  definitions: {
    "trial.started": { 1: identity },
    "trial.converted": { 1: identity },
    "experiment.opportunity": { 1: identity },
  },
});
try {
  const start = demo.clock.now();
  const day = 86_400_000;
  const subject = { tenantId: "team", subjectId: "account" };
  const experiment = defineExperiment({
    id: "trial",
    version: 1,
    startsAt: start,
    endsAt: new Date(+start + day),
    windowMs: day,
    variants: [
      { id: "onboarding", weight: 9, contentVersion: 1 },
      { id: "silent", weight: 1, contentVersion: 1, holdout: true },
    ],
  });
  const variant = assignVariant(experiment, subject);
  const client = demo.events.forTenant(subject.tenantId);
  const base = {
    subjectId: subject.subjectId,
    source: "app",
    version: 1,
    occurredAt: start,
  } as const;
  await client.ingest(
    [
      { ...base, eventId: "1", type: "trial.started", data: {} },
      {
        ...base,
        eventId: "2",
        type: "experiment.opportunity",
        data: {
          experimentId: experiment.id,
          experimentVersion: experiment.version,
          variantId: variant.id,
          contentVersion: variant.contentVersion,
        },
      },
      {
        ...base,
        eventId: "3",
        type: "trial.converted",
        occurredAt: new Date(+start + 1000),
        data: {},
      },
    ],
    { mode: "backfill" },
  );
  const to = new Date(+start + day * 2);
  const report = createAnalytics({
    tenantId: subject.tenantId,
    events: (await client.replay()).items,
    from: start,
    to,
    asOf: to,
    policyVersion: "trial-v1",
  });
  const funnel = report.funnel({ steps: ["trial.started", "trial.converted"], windowMs: day });
  const result = report.experiment({
    experiment,
    exposure: "experiment.opportunity",
    conversion: "trial.converted",
  });
  if (funnel.completed !== 1 || result.decision !== "insufficient_sample")
    throw new Error("One trial cannot establish a winner.");
} finally {
  await demo.close();
}
