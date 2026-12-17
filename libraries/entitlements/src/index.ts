import { assertId, systemClock } from "@makerkit/stack-kit";
import type { Clock } from "@makerkit/stack-kit";
import { readInstant } from "./instant.ts";
import { invalidId, invalidInput } from "./errors.ts";

export { EntitlementsError, isEntitlementsError } from "./errors.ts";
export type { EntitlementsErrorCode } from "./errors.ts";

/** An instant as a `Date` or an ISO 8601 string. */
export type Instant = Date | string;

/** Keep an immutable revision available for as long as subscribers reference it. */
export interface EntitlementPlan {
  readonly id: string;
  readonly revision: string;
  readonly features?: readonly string[];
  /** Entries also grant the feature. Zero is a bounded cap and null is unlimited. */
  readonly allowances?: Readonly<Record<string, number | null>>;
}

/** The plans an entitlements service decides from. */
export type PlanCatalog = readonly EntitlementPlan[];

// The patterns mark both keys optional so that plan types declaring `features?` or
// `allowances?` still match; a required key matches an optional pattern too. A plan without
// the key infers `unknown`, which contributes no feature. Inferred unions distribute, so a key
// typed as a union of shapes contributes every member's names.
type PlanFeatures<Plan> =
  | (Plan extends { readonly features?: infer Features }
      ? Features extends readonly (infer Feature extends string)[]
        ? Feature
        : never
      : never)
  | (Plan extends { readonly allowances?: infer Allowances } ? KeysOf<Allowances> : never);

/** Distribute over union members and stringify numeric keys as Object.entries does. */
type KeysOf<T> = T extends unknown ? `${Extract<keyof T, string | number>}` : never;

/**
 * The literal union of every feature a catalog's plans list or cap. A catalog typed only as
 * `EntitlementPlan[]` carries no feature names, so its features widen to `string`.
 */
// Widening is detected on the names themselves: a plan type such as
// `{ allowances?: Record<"seats", number> }` also accepts a loose EntitlementPlan, yet names
// exactly one feature.
export type FeatureOf<Catalog extends PlanCatalog> =
  string extends PlanFeatures<Catalog[number]> ? string : PlanFeatures<Catalog[number]>;

/** `endsAt` is exclusive. Cancellation takes effect immediately. */
export type EntitlementSubscription = {
  readonly tenantId: string;
  readonly planId: string;
  readonly revision: string;
} & (
  | { readonly status: "trialing"; readonly endsAt: Instant }
  | { readonly status: "active" | "canceled"; readonly endsAt?: Instant }
);

/** A live grant replaces the plan allowance. Omit cap or pass null for unlimited access. */
export type EntitlementOverride = {
  readonly tenantId: string;
  readonly feature: string;
  /** The exclusive instant at which the override stops applying. */
  readonly expiresAt?: Instant;
} & ({ readonly effect: "deny" } | { readonly effect: "grant"; readonly cap?: number | null });

/** A tenant's policy snapshot, read from one consistent database snapshot. */
export interface PolicySnapshot {
  readonly subscription: EntitlementSubscription | null;
  readonly overrides?: readonly EntitlementOverride[];
}

export type DenialReason =
  | "override_deny"
  | "no_subscription"
  | "canceled"
  | "trial_expired"
  | "subscription_expired"
  | "unknown_plan_revision"
  | "feature_unavailable";

export type EntitlementDecision<Feature extends string = string> =
  | { status: "allowed"; feature: Feature; reason: "plan" | "override_grant"; cap: number | null }
  | { status: "denied"; feature: Feature; reason: DenialReason };

/** Decisions for one authenticated tenant. */
export interface EntitlementsClient<Feature extends string = string> {
  readonly tenantId: string;
  /** Decides one feature. Malformed or foreign records throw `INVALID_INPUT`. */
  check(request: PolicySnapshot & { readonly feature: Feature }): EntitlementDecision<Feature>;
  /** Decides every catalog feature, in catalog order, for paywalls and settings screens. */
  listFeatures(snapshot: PolicySnapshot): EntitlementDecision<Feature>[];
}

export interface EntitlementsService<Feature extends string = string> {
  forTenant(tenantId: string): EntitlementsClient<Feature>;
}

export type EntitlementsOptions<Catalog extends PlanCatalog> = {
  plans: Catalog;
  /** Sampled once per decision. Defaults to the system clock. */
  clock?: Clock;
};

type Cap = number | null;

/** Plan revision → feature → cap, for one plan ID. */
type PlanRevisions = Map<string, Map<string, Cap>>;

const statuses: ReadonlySet<string> = new Set(["active", "canceled", "trialing"]);

function assertIdentifier(value: unknown, path: string): asserts value is string {
  assertId(value, path, invalidId);
}

function toTime(value: unknown, path: string): number {
  const time = readInstant(value);
  if (typeof time === "string") throw invalidInput(path, time);
  return time;
}

function assertAllowance(cap: unknown, path: string): asserts cap is Cap {
  if (cap !== null && (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0)) {
    throw invalidInput(path, "not_nonnegative_safe_integer");
  }
}

function isPlainRecord(value: unknown): boolean {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Resolves a plan revision into feature caps. Listed features are unlimited unless capped. */
function planGrants(plan: EntitlementPlan, path: string): Map<string, Cap> {
  if (plan.features !== undefined && !Array.isArray(plan.features)) {
    throw invalidInput(`${path}.features`, "not_array");
  }
  if (plan.allowances !== undefined && !isPlainRecord(plan.allowances)) {
    throw invalidInput(`${path}.allowances`, "not_record");
  }
  const grants = new Map<string, Cap>();
  for (const feature of plan.features ?? []) {
    assertIdentifier(feature, `${path}.features`);
    grants.set(feature, null);
  }
  for (const [feature, cap] of Object.entries(plan.allowances ?? {})) {
    assertIdentifier(feature, `${path}.allowances`);
    assertAllowance(cap, `${path}.allowances.${feature}`);
    grants.set(feature, cap);
  }
  return grants;
}

function buildCatalog(plans: PlanCatalog) {
  if (!Array.isArray(plans)) throw invalidInput("plans", "not_array");
  const catalog = new Map<string, PlanRevisions>();
  const features = new Set<string>();
  plans.forEach((plan: EntitlementPlan, index) => {
    const path = `plans.${index}`;
    assertIdentifier(plan?.id, `${path}.id`);
    assertIdentifier(plan.revision, `${path}.revision`);
    const revisions: PlanRevisions = catalog.get(plan.id) ?? new Map();
    if (revisions.has(plan.revision)) throw invalidInput(`${path}.revision`, "duplicate_revision");
    const grants = planGrants(plan, path);
    for (const feature of grants.keys()) features.add(feature);
    revisions.set(plan.revision, grants);
    catalog.set(plan.id, revisions);
  });
  return { catalog, features: [...features] };
}

/** The validated subscription with its end as epoch milliseconds. */
type Subscription = { planId: string; revision: string; status: string; endsAt: number | null };

function readSubscription(tenantId: string, subscription: unknown): Subscription | null {
  if (subscription === null) return null;
  if (typeof subscription !== "object") throw invalidInput("subscription", "not_object");
  const record = subscription as Partial<Record<keyof EntitlementSubscription, unknown>>;
  if (record.tenantId !== tenantId) throw invalidInput("subscription.tenantId", "tenant_mismatch");
  assertIdentifier(record.planId, "subscription.planId");
  assertIdentifier(record.revision, "subscription.revision");
  if (typeof record.status !== "string" || !statuses.has(record.status)) {
    throw invalidInput("subscription.status", "unknown_status");
  }
  // A trial always ends; other statuses may carry an end.
  if (record.status === "trialing" && record.endsAt === undefined) {
    throw invalidInput("subscription.endsAt", "required_for_trial");
  }
  const endsAt = record.endsAt === undefined ? null : toTime(record.endsAt, "subscription.endsAt");
  return { planId: record.planId, revision: record.revision, status: record.status, endsAt };
}

/** Validates every override and returns the live ones by feature. */
function liveOverrides(
  tenantId: string,
  overrides: unknown,
  at: number,
): Map<string, EntitlementOverride> {
  if (overrides !== undefined && !Array.isArray(overrides)) {
    throw invalidInput("overrides", "not_array");
  }
  const live = new Map<string, EntitlementOverride>();
  ((overrides ?? []) as readonly EntitlementOverride[]).forEach((override, index) => {
    const path = `overrides.${index}`;
    if (override?.tenantId !== tenantId) throw invalidInput(`${path}.tenantId`, "tenant_mismatch");
    assertIdentifier(override.feature, `${path}.feature`);
    if (override.effect === "grant") {
      if (override.cap !== undefined) assertAllowance(override.cap, `${path}.cap`);
    } else if (override.effect !== "deny") {
      throw invalidInput(`${path}.effect`, "unknown_effect");
    }
    const expiresAt =
      override.expiresAt === undefined ? null : toTime(override.expiresAt, `${path}.expiresAt`);
    if (expiresAt !== null && at >= expiresAt) return;
    if (live.has(override.feature))
      throw invalidInput(`${path}.feature`, "duplicate_live_override");
    live.set(override.feature, override);
  });
  return live;
}

/**
 * Creates an entitlements service from a plan catalog, copied at creation. Declare the plans
 * inline (or `as const`) so `check({ feature })` accepts only the catalog's features.
 *
 * @throws `EntitlementsError` `INVALID_INPUT` for a malformed catalog.
 */
export function createEntitlements<const Catalog extends PlanCatalog>({
  plans,
  clock = systemClock,
}: EntitlementsOptions<Catalog>): EntitlementsService<FeatureOf<Catalog>> {
  type Feature = FeatureOf<Catalog>;
  const { catalog, features } = buildCatalog(plans);

  function now(): number {
    const instant: unknown = clock.now();
    // The shared instant parser recognizes genuine Dates across realms. Clocks must return a Date.
    if (typeof instant !== "object") throw invalidInput("clock", "invalid_instant");
    return toTime(instant, "clock");
  }

  return {
    forTenant(tenantId) {
      assertIdentifier(tenantId, "tenantId");

      /** Validates a snapshot once, then decides any number of features from it. */
      function decider(snapshot: PolicySnapshot) {
        if (typeof snapshot !== "object" || snapshot === null) {
          throw invalidInput("snapshot", "not_object");
        }
        const at = now();
        const subscription = readSubscription(tenantId, snapshot.subscription);
        const overrides = liveOverrides(tenantId, snapshot.overrides, at);

        return (feature: Feature): EntitlementDecision<Feature> => {
          const deny = (reason: DenialReason) => ({ status: "denied" as const, feature, reason });
          // Live overrides win over the plan, and apply even without a subscription.
          const override = overrides.get(feature);
          if (override?.effect === "deny") return deny("override_deny");
          if (override?.effect === "grant") {
            return {
              status: "allowed",
              feature,
              reason: "override_grant",
              cap: override.cap ?? null,
            };
          }
          if (!subscription) return deny("no_subscription");
          if (subscription.status === "canceled") return deny("canceled");
          if (subscription.endsAt !== null && at >= subscription.endsAt) {
            return deny(
              subscription.status === "trialing" ? "trial_expired" : "subscription_expired",
            );
          }
          const grants = catalog.get(subscription.planId)?.get(subscription.revision);
          if (!grants) return deny("unknown_plan_revision");
          const cap = grants.get(feature);
          if (cap === undefined) return deny("feature_unavailable");
          return { status: "allowed", feature, reason: "plan", cap };
        };
      }

      return {
        tenantId,
        check(request) {
          assertIdentifier(request?.feature, "feature");
          return decider(request)(request.feature);
        },
        listFeatures(snapshot) {
          const decide = decider(snapshot);
          return features.map((feature) => decide(feature as Feature));
        },
      };
    },
  };
}
