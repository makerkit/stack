import {
  compare,
  conversions,
  id,
  int,
  invalid,
  object,
  time,
  type ConversionPolicy,
  type Snapshot,
} from "./snapshot.ts";

export type ExperimentVariant = {
  id: string;
  weight: number;
  contentVersion: number;
  holdout?: boolean;
};
export type AssignedVariant = Readonly<Required<ExperimentVariant>>;
export type ExperimentDefinition = {
  id: string;
  version: number;
  variants: readonly ExperimentVariant[];
  startsAt: Date;
  /** Exclusive end of enrollment. */
  endsAt: Date;
  /** Observation window from each subject's first opportunity. */
  windowMs: number;
  /** Extra wait for late receipts before assessing a winner. */
  lateArrivalMs?: number;
};

export type Experiment = Readonly<{
  id: string;
  version: number;
  variants: readonly AssignedVariant[];
  startsAtMs: number;
  endsAtMs: number;
  windowMs: number;
  lateArrivalMs: number;
  totalWeight: number;
}>;

// Frozen objects alone are insufficient. A reconstructed definition must pass validation
// again before it can influence assignment or winner selection.
const compiled = new WeakSet<Experiment>();

export function defineExperiment(input: ExperimentDefinition): Experiment {
  object(input);
  const experimentId = id(input.id, "id");
  const version = int(input.version, "version");
  const startsAtMs = time(input.startsAt, "startsAt");
  const endsAtMs = time(input.endsAt, "endsAt");
  const windowMs = int(input.windowMs, "windowMs");
  const lateArrivalMs = input.lateArrivalMs === undefined ? 0 : input.lateArrivalMs;
  if (!Number.isSafeInteger(lateArrivalMs) || lateArrivalMs < 0)
    invalid("lateArrivalMs", "out_of_range");
  if (endsAtMs <= startsAtMs || endsAtMs + windowMs + lateArrivalMs > 253_402_300_799_999)
    invalid("endsAt", "invalid_horizon");
  if (!Array.isArray(input.variants) || input.variants.length < 2 || input.variants.length > 32)
    invalid("variants", "invalid_length");
  const unique = new Set<string>();
  let totalWeight = 0;
  let holdouts = 0;
  const variants = Array.from(input.variants, (entry: ExperimentVariant) => {
    object(entry, "variant");
    const variantId = id(entry.id, "variant.id");
    if (unique.has(variantId)) invalid("variant.id", "duplicate");
    unique.add(variantId);
    const weight = int(entry.weight, "weight", 1_000_000);
    totalWeight += weight;
    if (entry.holdout !== undefined && typeof entry.holdout !== "boolean")
      invalid("holdout", "not_boolean");
    if (entry.holdout && ++holdouts > 1) invalid("variants", "multiple_holdouts");
    return Object.freeze({
      id: variantId,
      weight,
      contentVersion: int(entry.contentVersion, "contentVersion"),
      holdout: entry.holdout === true,
    });
  });
  variants.sort((a, b) => compare(a.id, b.id));
  const compiledExperiment = Object.freeze({
    id: experimentId,
    version,
    startsAtMs,
    endsAtMs,
    windowMs,
    lateArrivalMs,
    totalWeight,
    variants: Object.freeze(variants),
  });
  compiled.add(compiledExperiment);
  return compiledExperiment;
}

function check(experiment: Experiment) {
  object(experiment, "experiment");
  if (!compiled.has(experiment)) invalid("experiment", "use_define_experiment");
}

// Stable non-secret allocation. Sort variants before bucketing and frame key parts to avoid
// concatenation ambiguity. Version changes intentionally produce an independent allocation.
function bucket(key: string): number {
  let hash = 2166136261;
  for (const byte of new TextEncoder().encode(key)) hash = Math.imul(hash ^ byte, 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return ((hash ^ (hash >>> 16)) >>> 0) / 4_294_967_296;
}

export function assignVariant(
  experiment: Experiment,
  subject: { tenantId: string; subjectId: string },
): AssignedVariant {
  check(experiment);
  object(subject, "subject");
  const key = JSON.stringify([
    id(subject.tenantId, "tenantId"),
    experiment.id,
    experiment.version,
    id(subject.subjectId, "subjectId"),
  ]);
  let at = bucket(key) * experiment.totalWeight;
  for (const variant of experiment.variants) {
    if (at < variant.weight) return variant;
    at -= variant.weight;
  }
  invalid("experiment", "invalid_weights");
}

export type ExperimentPolicy = ConversionPolicy & {
  experiment: Experiment;
  /** Record the same opportunity event for treatments and holdouts. */
  exposure: string;
  minimumSubjects?: number;
  /** Minimum absolute difference in conversion probabilities, between zero and one. */
  minimumLift?: number;
  /** Family-wise error budget for a fixed endpoint. Defaults to 0.05. */
  alpha?: number;
};

export type VariantResult = AssignedVariant & {
  subjects: number;
  conversions: number;
  rate: number | null;
  /** Difference from the unmessaged holdout, if measured. */
  incrementalRate: number | null;
  incrementalConversions: number | null;
};

export type ExperimentDecision =
  | "incomplete_window"
  | "running"
  | "invalid_exposure"
  | "insufficient_sample"
  | "allocation_imbalance"
  | "inconclusive"
  | "holdout"
  | "winner";
export type ExperimentResult = {
  decision: ExperimentDecision;
  winner: string | null;
  invalidExposures: number;
  variants: VariantResult[];
};

function decide(
  scope: Snapshot,
  policy: ExperimentPolicy,
  variants: VariantResult[],
  invalidExposures: number,
): ExperimentDecision {
  const { experiment, minimumSubjects = 100, minimumLift = 0, alpha = 0.05 } = policy;
  const horizon = experiment.endsAtMs + experiment.windowMs;
  if (scope.from > experiment.startsAtMs) return "incomplete_window";
  if (scope.to < horizon || scope.asOf < horizon + experiment.lateArrivalMs) return "running";
  if (invalidExposures) return "invalid_exposure";
  if (variants.some((result) => result.subjects < minimumSubjects)) return "insufficient_sample";
  const total = variants.reduce((sum, v) => sum + v.subjects, 0);
  const k = variants.length;
  const tolerance = Math.sqrt(Math.log((2 * k) / alpha) / (2 * total));
  if (
    variants.some(
      (v) => Math.abs(v.subjects / total - v.weight / experiment.totalWeight) > tolerance,
    )
  )
    return "allocation_imbalance";
  const best = variants[0]!;
  // Simultaneous one-sided Hoeffding bounds across all ordered pairs cover choosing the
  // best observed arm after looking at the data. This assumes a single prespecified look.
  const log = Math.log((k * (k - 1)) / alpha);
  for (const other of variants.slice(1)) {
    const error = Math.sqrt(((1 / best.subjects + 1 / other.subjects) * log) / 2);
    if (best.rate! - other.rate! - error <= minimumLift) return "inconclusive";
  }
  return best.holdout ? "holdout" : "winner";
}

export function measureExperiment(scope: Snapshot, policy: ExperimentPolicy): ExperimentResult {
  object(policy);
  const { experiment, minimumSubjects = 100, minimumLift = 0, alpha = 0.05 } = policy;
  check(experiment);
  id(policy.exposure, "exposure");
  if (policy.exposure === policy.conversion) invalid("exposure", "also_conversion");
  int(minimumSubjects, "minimumSubjects");
  if (!Number.isFinite(minimumLift) || minimumLift < 0 || minimumLift >= 1)
    invalid("minimumLift", "out_of_range");
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha > 0.1) invalid("alpha", "out_of_range");
  const arms = new Map(
    experiment.variants.map((variant) => [
      variant.id,
      {
        ...variant,
        subjects: 0,
        conversions: 0,
        rate: null,
        incrementalRate: null,
        incrementalConversions: null,
      } as VariantResult,
    ]),
  );
  const subjects = new Map<string, { arm: VariantResult; at: number; converted: boolean }>();
  let invalidExposures = 0;
  for (const event of scope.events) {
    if (
      event.type !== policy.exposure ||
      event.data.experimentId !== experiment.id ||
      event.data.experimentVersion !== experiment.version
    )
      continue;
    const at = event.occurredAt.getTime();
    if (at < experiment.startsAtMs || at >= experiment.endsAtMs || at < scope.from) continue;
    const variant = assignVariant(experiment, event);
    if (
      event.data.variantId !== variant.id ||
      event.data.contentVersion !== variant.contentVersion
    ) {
      invalidExposures++;
      continue;
    }
    if (subjects.has(event.subjectId)) continue;
    const arm = arms.get(variant.id)!;
    arm.subjects++;
    subjects.set(event.subjectId, { arm, at, converted: false });
  }
  for (const event of conversions(scope, policy)) {
    const subject = subjects.get(event.subjectId);
    if (!subject || subject.converted) continue;
    const elapsed = event.occurredAt.getTime() - subject.at;
    if (elapsed <= 0 || elapsed >= experiment.windowMs) continue;
    subject.converted = true;
    subject.arm.conversions++;
  }
  const variants = [...arms.values()];
  for (const variant of variants)
    variant.rate = variant.subjects ? variant.conversions / variant.subjects : null;
  const baseline = variants.find((v) => v.holdout)?.rate ?? null;
  for (const variant of variants) {
    if (baseline === null || variant.rate === null) continue;
    variant.incrementalRate = variant.rate - baseline;
    variant.incrementalConversions = variant.incrementalRate * variant.subjects;
  }
  variants.sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || compare(a.id, b.id));
  const decision = decide(scope, policy, variants, invalidExposures);
  return {
    variants,
    invalidExposures,
    decision,
    winner: decision === "winner" ? variants[0]!.id : null,
  };
}
