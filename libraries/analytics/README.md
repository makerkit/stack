# MakerKit Analytics

![MakerKit Analytics · @makerkit/analytics](../../docs/artwork/analytics/analytics-wide.svg)

Measure conversions, retention and experiments on a bounded, authorized snapshot of [Events](https://github.com/makerkit/stack/tree/main/libraries/events). Calendar labels use [Reporting](https://github.com/makerkit/stack/tree/main/libraries/reporting). The host owns collection, retention, experiment registration and permissions. No tracking pixels, cookies or provider calls are installed.

## Try the example

**Source preview.** From a Stack checkout containing `libraries/analytics`, use Node.js 24.11 or later in the 24.x line and the pnpm version in the root manifest.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter '@makerkit/analytics...' build
node libraries/analytics/examples/trial.ts
```

## Attribute conversions and inspect a funnel

<!-- snippet:preamble -->

```ts
import { createAnalytics } from "@makerkit/analytics";
import type { BusinessEvent } from "@makerkit/events";

declare const events: BusinessEvent[];
declare const tenantId: string;
```

```ts
const day = 86_400_000;
const report = createAnalytics({
  tenantId,
  events,
  from: new Date("2026-05-01T00:00:00Z"),
  to: new Date("2026-06-01T00:00:00Z"),
  asOf: new Date("2026-06-03T00:00:00Z"),
  retainedFrom: new Date("2026-01-01T00:00:00Z"),
  policyVersion: "trial-v1",
});

const orders = report.attribute({
  conversion: "trial.converted",
  conversionId(event) {
    if (typeof event.data.orderId !== "string") throw new Error("Missing order ID.");
    return event.data.orderId;
  },
  model: "last",
  touches: [
    { type: "email.opened", kind: "open", channel: "email", windowMs: day },
    { type: "sms.clicked", kind: "click", channel: "sms", windowMs: 5 * day },
  ],
  isBotClick: (event) => event.data.agent === "scanner",
});

const funnel = report.funnel({
  steps: ["trial.started", "project.created", "trial.converted"],
  windowMs: 14 * day,
});

const retention = report.cohorts({
  entry: "trial.started",
  returned: "session.active",
  period: "week",
  periods: 8,
  timeZone: "America/New_York",
});
```

- Supply one tenant's authorized event revisions, including any pre-window history needed for lookback, deduplication and first entry. Use Events replay pages. Resolve aliases to one stable subject consistently if your host owns cross-device identity. Keep brands separate when authorizing the input. Mixed tenants and conflicting revisions are refused.
- Resolve the highest revision ingested by `asOf`, then apply `[from, to)` to event time. The cutoff must be at least `to`. A late correction can move an event in either direction. For a repeatable run pin `report.manifest()`, the exact input revisions, policy, time-zone database and experiment definition. A cutoff alone cannot restore rows after retention, erasure or a delayed transaction commit. Recompute affected periods after corrections and purge derived data on erasure.
- The earliest observation of a business conversion ID wins across sources. A key shared by two subjects raises `CONVERSION_CONFLICT`. Without `conversionId`, deduplication uses source and event ID. First or last touch receives one credit per conversion over `[conversion - window, conversion)`. Unmatched conversions remain visible. Equal touch times break ties by source and event ID.
- Use a touch's `when` predicate to separate channels sharing a type. Ambiguous matches are refused. Opens flagged `machine: true` and clicks flagged `bot: true` are excluded by default. Supply `isMachineOpen` and `isBotClick` for additional provider signals. Set `includeAutomated: true` for a raw comparison. These classifications apply to attribution. Select human-only event types for funnels and experiments. Use synchronous, deterministic callbacks. `incompleteLookback` flags a declared retention cutoff inside the requested window.
- Funnels count distinct subjects completing ordered prefixes, including later attempts after timeout. The first step must fall inside the report. The final step must occur before the attempt window ends. Equal instants use source and event ID order. Cohorts group the first retained entry per subject, start weeks on Monday and count one return per civil bucket after entry. Offset zero is the entry period. Incomplete buckets are `null`. Earlier history lost to retention can change the first observed entry.

## Experiments and holdouts

```ts
import { assignVariant, defineExperiment } from "@makerkit/analytics";

const experiment = defineExperiment({
  id: "trial-onboarding",
  version: 1,
  startsAt: new Date("2026-05-01T00:00:00Z"),
  endsAt: new Date("2026-05-15T00:00:00Z"),
  windowMs: 7 * 86_400_000,
  lateArrivalMs: 2 * 86_400_000,
  variants: [
    { id: "welcome", weight: 9, contentVersion: 2 },
    { id: "silent", weight: 1, contentVersion: 1, holdout: true },
  ],
});
const variant = assignVariant(experiment, { tenantId: "workspace", subjectId: "subscriber" });
const opportunity = {
  experimentId: experiment.id,
  experimentVersion: experiment.version,
  variantId: variant.id,
  contentVersion: variant.contentVersion,
};
```

Register one immutable definition per experiment ID and version. Persist the original definition and call `defineExperiment` on load. Reconstructed assignment objects are refused. Version changes reallocate subjects. Positive integer weights control allocation. A deterministic, non-secret hash of tenant, experiment, version and subject makes assignment stable across retries and coordinated channels. Use trusted subject IDs, keep assignment fixed after identity changes, and version the exact rendered content. Assignment grants no permission to contact a person.

Record identical eligibility opportunities for **all** arms, with the `opportunity` object above as event data, before deciding which channels to use. Never send to a holdout. Record actual deliveries separately. Run `report.experiment({ experiment, exposure: "experiment.opportunity", conversion: "trial.converted" })`. The [trial example](examples/trial.ts) runs on synthetic events with no messages sent.

The denominator is distinct enrolled subjects. Count at most one conversion strictly after the first opportunity and before its observation window expires. Repeated exposures do not restart the window. An unmessaged holdout supplies the baseline for incremental rate and estimated incremental conversions. Without a baseline these fields are null. This estimates the effect of assignment, including delivery failures.

The evaluator withholds a winner until enrollment, the full observation horizon and the late-arrival allowance have closed. It also checks assignment and content, arm sizes, and sample allocation. Defaults require 100 subjects per arm and use a family-wise error budget of 0.05. For each ordered pair the conservative one-sided Hoeffding margin is `sqrt((1/nA + 1/nB) * log(k*(k-1)/alpha) / 2)` for `k` arms. The leading arm must beat every other arm by more than the margin plus the prespecified absolute `minimumLift`. A leading holdout never promotes a treatment.

Choose the endpoint, audience, conversion, sample requirements and lift threshold in advance. The bound assumes independent randomized subjects, complete and equally measured eligibility, a binary outcome and one fixed analysis. It does not cover repeated looks, overlapping experiments, missing exposure logs, correlated subjects or selecting among multiple outcomes. Treat early rates as descriptive. Verify data completeness and operational guardrails before acting. The package never promotes content automatically.

## Limits and checks

The in-memory snapshot accepts at most 250,000 revisions. Bound payload sizes and select only the data needed. For larger histories partition by whole subjects after deduplicating business IDs, or precompute in the host database. Never combine decisions from separate partitions. Policies cap touches, steps and variants at 32, and cohorts at 5,000 entry buckets and 120 periods. Measure throughput with your own event sizes and filters.

Run `pnpm --filter @makerkit/analytics test:unit` to exercise synthetic Events replay, late corrections, daylight saving time, filtering, conversion deduplication and experiment decisions.
