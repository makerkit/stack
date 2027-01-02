import { attribute, type AttributionPolicy, type AttributionResult } from "./attribution.ts";
import {
  cohorts,
  funnel,
  type CohortPolicy,
  type CohortRow,
  type FunnelPolicy,
  type FunnelResult,
} from "./behavior.ts";
import { measureExperiment, type ExperimentPolicy, type ExperimentResult } from "./experiments.ts";
import { manifest, snapshot, type AnalyticsManifest, type AnalyticsOptions } from "./snapshot.ts";

export {
  AnalyticsError,
  isAnalyticsError,
  type AnalyticsErrorCode,
  type AnalyticsManifest,
  type AnalyticsOptions,
  type ConversionPolicy,
} from "./snapshot.ts";
export type {
  AttributionCredit,
  AttributionPolicy,
  AttributionResult,
  EventPredicate,
  TouchPolicy,
} from "./attribution.ts";
export type { CohortPolicy, CohortRow, FunnelPolicy, FunnelResult } from "./behavior.ts";
export {
  assignVariant,
  defineExperiment,
  type AssignedVariant,
  type Experiment,
  type ExperimentDecision,
  type ExperimentDefinition,
  type ExperimentPolicy,
  type ExperimentResult,
  type ExperimentVariant,
  type VariantResult,
} from "./experiments.ts";

export interface AnalyticsClient {
  manifest(): AnalyticsManifest;
  attribute(policy: AttributionPolicy): AttributionResult;
  funnel(policy: FunnelPolicy): FunnelResult;
  cohorts(policy: CohortPolicy): CohortRow[];
  experiment(policy: ExperimentPolicy): ExperimentResult;
}

/** A bounded immutable snapshot of one authorized tenant's retained event history. */
export function createAnalytics(options: AnalyticsOptions): AnalyticsClient {
  const scope = snapshot(options);
  return {
    manifest: () => manifest(scope),
    attribute: (policy) => attribute(scope, policy),
    funnel: (policy) => funnel(scope, policy),
    cohorts: (policy) => cohorts(scope, policy),
    experiment: (policy) => measureExperiment(scope, policy),
  };
}
