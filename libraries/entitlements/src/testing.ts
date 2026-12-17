import { fakeClock, type FakeClock } from "@makerkit/stack-kit/testing/clock";
import { createEntitlements } from "./index.ts";
import type { EntitlementsService, FeatureOf, PlanCatalog } from "./index.ts";

export type TestEntitlementsOptions<Catalog extends PlanCatalog> = {
  plans: Catalog;
  /** Defaults to a fake clock at 2026-01-01T00:00:00Z. */
  clock?: FakeClock;
};

/** An entitlements service with a clock that moves only when the test moves it. */
export interface TestEntitlements<Feature extends string> {
  readonly entitlements: EntitlementsService<Feature>;
  readonly clock: FakeClock;
}

/**
 * Creates an entitlements service for consumer tests, with a fake clock to expire trials and
 * overrides deterministically. Entitlements has no storage, so no database is involved.
 */
export function createTestEntitlements<const Catalog extends PlanCatalog>(
  options: TestEntitlementsOptions<Catalog>,
): TestEntitlements<FeatureOf<Catalog>> {
  const clock = options.clock ?? fakeClock();
  return { entitlements: createEntitlements({ plans: options.plans, clock }), clock };
}
