import { expect, test } from "vite-plus/test";
import type { BusinessEvent } from "@makerkit/events";
import {
  assignVariant,
  createAnalytics,
  defineExperiment,
  type ExperimentDefinition,
} from "@makerkit/analytics";

const start = Date.UTC(2026, 0, 1);
const at = (ms: number) => new Date(start + ms);
const options: ExperimentDefinition = {
  id: "copy",
  version: 1,
  startsAt: at(0),
  endsAt: at(1000),
  windowMs: 1000,
  lateArrivalMs: 100,
  variants: [
    { id: "short", weight: 1, contentVersion: 2 },
    { id: "long", weight: 1, contentVersion: 1 },
    { id: "silent", weight: 1, contentVersion: 1, holdout: true },
  ],
};
const experiment = defineExperiment(options);
const policy = { experiment, exposure: "opportunity", conversion: "trial.paid" };
const bounds = {
  tenantId: "acme",
  from: at(0),
  to: at(2000),
  asOf: at(2100),
  policyVersion: "test-v1",
};

function event(index: number, kind: "opportunity" | "trial.paid", ms: number): BusinessEvent {
  const subjectId = "account-" + String(index);
  const variant = assignVariant(experiment, { tenantId: "acme", subjectId });
  return {
    source: "app",
    tenantId: "acme",
    subjectId,
    type: kind,
    version: 1,
    revision: 1,
    eventId: subjectId + "/" + kind,
    occurredAt: at(ms),
    ingestedAt: at(ms),
    mode: "live",
    data:
      kind === "opportunity"
        ? {
            experimentId: "copy",
            experimentVersion: 1,
            variantId: variant.id,
            contentVersion: variant.contentVersion,
          }
        : {},
  };
}
const exposures = Array.from({ length: 1500 }, (_, index) => event(index, "opportunity", 100));
const payments = exposures.flatMap((e, index) =>
  e.data.variantId === "short" ? [event(index, "trial.paid", 200)] : [],
);
const all = [...exposures, ...payments];

test("stable allocation ignores variant order and scopes assignment to tenant and version", () => {
  const reversed = defineExperiment({ ...options, variants: options.variants.toReversed() });
  const v2 = defineExperiment({ ...options, version: 2 });
  const subjects = exposures.slice(0, 30);
  expect(subjects.map((e) => assignVariant(reversed, e))).toEqual(
    subjects.map((e) => assignVariant(experiment, e)),
  );
  expect(subjects.some((e) => assignVariant(v2, e).id !== e.data.variantId)).toBe(true);
  expect(
    subjects.some(
      (e) =>
        assignVariant(experiment, { tenantId: "other", subjectId: e.subjectId }).id !==
        e.data.variantId,
    ),
  ).toBe(true);
  expect(() =>
    defineExperiment({ ...options, variants: [options.variants[0]!, options.variants[0]!] }),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});

test("winner compares all variants and measures lift from the unmessaged holdout once per subject", () => {
  const repeated = exposures.map((e) => ({ ...e, source: "another-channel", occurredAt: at(130) }));
  const duplicates = payments.map((e) => ({
    ...e,
    source: "second-provider",
    occurredAt: at(300),
  }));
  const report = createAnalytics({ ...bounds, events: [...all, ...repeated, ...duplicates] });
  const result = report.experiment(policy);
  expect(result).toMatchObject({ decision: "winner", winner: "short", invalidExposures: 0 });
  expect(result.variants[0]).toMatchObject({
    subjects: payments.length,
    conversions: payments.length,
    rate: 1,
    incrementalRate: 1,
    incrementalConversions: payments.length,
  });
  expect(result.variants.reduce((n, v) => n + v.subjects, 0)).toBe(1500);
  expect(report.experiment({ ...policy, minimumSubjects: 1000 }).decision).toBe(
    "insufficient_sample",
  );
  expect(report.experiment({ ...policy, minimumLift: 0.99 }).decision).toBe("inconclusive");
  expect(createAnalytics({ ...bounds, events: exposures }).experiment(policy).decision).toBe(
    "inconclusive",
  );
});

test("no promotion until the observation and late arrival windows close or when exposure evidence is inconsistent", () => {
  expect(
    createAnalytics({ ...bounds, asOf: at(2099), events: all }).experiment(policy).decision,
  ).toBe("running");
  expect(createAnalytics({ ...bounds, from: at(1), events: all }).experiment(policy).decision).toBe(
    "incomplete_window",
  );
  const wrong = {
    ...exposures[0]!,
    eventId: "mismatch",
    data: { ...exposures[0]!.data, contentVersion: 999 },
  };
  expect(createAnalytics({ ...bounds, events: [...all, wrong] }).experiment(policy)).toMatchObject({
    decision: "invalid_exposure",
    winner: null,
    invalidExposures: 1,
  });
  const skew = exposures.filter((e, i) => e.data.variantId === "short" || i % 5 === 0);
  expect(
    createAnalytics({ ...bounds, events: skew }).experiment({ ...policy, minimumSubjects: 10 })
      .decision,
  ).toBe("allocation_imbalance");
});

test("payments before exposure, outside the window and for unexposed subjects do not count", () => {
  const rows = [
    event(0, "opportunity", 100),
    event(1, "opportunity", 100),
    event(0, "trial.paid", 50),
    event(1, "trial.paid", 1100),
    event(2, "trial.paid", 120),
  ];
  const result = createAnalytics({ ...bounds, events: rows }).experiment(policy);
  expect(result.variants.reduce((n, v) => n + v.conversions, 0)).toBe(0);
  expect(result.winner).toBeNull();
});

test("a frozen but fabricated single treatment cannot declare itself a winner", () => {
  const invalidExperiment = Object.freeze({
    ...experiment,
    totalWeight: 1,
    variants: Object.freeze([experiment.variants[0]!]),
  });
  const single = exposures.find((e) => e.data.variantId === invalidExperiment.variants[0]!.id)!;
  const report = createAnalytics({ ...bounds, events: [single] });
  expect(() =>
    report.experiment({ ...policy, experiment: invalidExperiment, minimumSubjects: 1 }),
  ).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
});
