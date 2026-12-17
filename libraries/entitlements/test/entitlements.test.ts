import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import {
  createEntitlements,
  isEntitlementsError,
  type EntitlementPlan,
  type EntitlementSubscription,
  type FeatureOf,
} from "../src/index.ts";
import { createTestEntitlements } from "../src/testing.ts";

const plans = [
  { id: "pro", revision: "1", features: ["exports"], allowances: { seats: 0, audit: null } },
  { id: "pro", revision: "2", allowances: { seats: 20 } },
] as const;
const subscription: EntitlementSubscription = {
  tenantId: "acme",
  status: "active",
  planId: "pro",
  revision: "1",
};
const at = { now: () => new Date("2026-06-01T00:00:00Z") };
const acme = createEntitlements({ plans, clock: at }).forTenant("acme");

function invalid(path: string, reason: string) {
  return expect.objectContaining({
    name: "EntitlementsError",
    code: "INVALID_INPUT",
    details: { path, reason },
  });
}

describe("entitlement decisions", () => {
  it("pins existing subscribers to an exact plan revision and distinguishes zero, unlimited, and absent", () => {
    expect(acme.check({ feature: "seats", subscription })).toEqual({
      status: "allowed",
      reason: "plan",
      feature: "seats",
      cap: 0,
    });
    for (const feature of ["audit", "exports"] as const) {
      expect(acme.check({ feature, subscription })).toMatchObject({ status: "allowed", cap: null });
    }
    expect(
      acme.check({ feature: "seats", subscription: { ...subscription, revision: "2" } }),
    ).toMatchObject({
      cap: 20,
    });
    expect(
      acme.check({ feature: "exports", subscription: { ...subscription, revision: "2" } }),
    ).toMatchObject({
      status: "denied",
      reason: "feature_unavailable",
    });
    expect(
      acme.check({ feature: "seats", subscription: { ...subscription, revision: "3" } }),
    ).toMatchObject({
      status: "denied",
      reason: "unknown_plan_revision",
    });
  });

  it("types feature names from the catalog, so a typo fails to compile", () => {
    expectTypeOf<FeatureOf<typeof plans>>().toEqualTypeOf<"exports" | "seats" | "audit">();
    // @ts-expect-error "exprots" is not a feature of any plan.
    expect(acme.check({ feature: "exprots", subscription })).toMatchObject({
      reason: "feature_unavailable",
    });
    const loose: readonly EntitlementPlan[] = plans;
    expectTypeOf<FeatureOf<typeof loose>>().toEqualTypeOf<string>();
  });

  it("infers numeric allowance keys as the feature names returned by listFeatures", () => {
    const numeric = [{ id: "pro", revision: "1", allowances: { 42: 3 } }] as const;
    expectTypeOf<FeatureOf<typeof numeric>>().toEqualTypeOf<"42">();
    const client = createEntitlements({ plans: numeric }).forTenant("acme");
    const decision = client.check({ feature: "42", subscription });
    expect(decision).toMatchObject({ status: "allowed", feature: "42", cap: 3 });
    expect(client.listFeatures({ subscription })).toEqual([decision]);
  });

  it("accepts genuine cross-realm clock dates and refuses Date impostors with a typed error", () => {
    const check = (instant: Date) =>
      createEntitlements({ plans, clock: { now: () => instant } })
        .forTenant("acme")
        .check({ feature: "seats", subscription: { ...subscription, endsAt: new Date(0) } });
    expect(check(runInNewContext("new Date(0)") as Date).reason).toBe("subscription_expired");
    expect(() => check(Object.create(Date.prototype) as Date)).toThrow(
      invalid("clock", "invalid_instant"),
    );
  });

  it("accepts only ISO 8601 instants with an offset, whatever the host time zone", () => {
    const original = process.env.TZ;
    try {
      for (const zone of ["America/Los_Angeles", "Asia/Kolkata"]) {
        process.env.TZ = zone;
        const checkEndsAt = (endsAt: string) =>
          acme.check({ feature: "seats", subscription: { ...subscription, endsAt } });
        for (const [endsAt, reason] of [
          ["1", "invalid_instant"],
          ["March 7, 2026", "invalid_instant"],
          ["2026-07-01", "invalid_instant"],
          ["2026-07-01T00:00:00", "missing_offset"],
          ["2026-07-01T00:00:00.0001Z", "sub_millisecond"],
          ["9999-12-31T23:59:59-23:59", "out_of_range"],
        ] as const) {
          expect(() => checkEndsAt(endsAt), `${zone} ${endsAt}`).toThrow(
            invalid("subscription.endsAt", reason),
          );
        }
        // The same instant decides the same way in every host time zone.
        expect(checkEndsAt("2026-06-01T05:31+05:30")).toMatchObject({ status: "allowed" });
        expect(checkEndsAt("2026-06-01t00:00z")).toMatchObject({ status: "denied" });
        expect(checkEndsAt("2026-05-31T17:00:00.000-07:00")).toMatchObject({ status: "denied" });
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("types feature names from plans that declare features and allowances as optional", () => {
    type Plan = {
      readonly id: string;
      readonly revision: string;
      readonly features?: readonly ("exports" | "sso")[];
      readonly allowances?: { readonly seats?: number | null };
    };
    expectTypeOf<FeatureOf<readonly Plan[]>>().toEqualTypeOf<"exports" | "sso" | "seats">();
    type FeaturesOnly = {
      readonly id: string;
      readonly revision: string;
      readonly features?: readonly "sso"[];
    };
    expectTypeOf<FeatureOf<readonly FeaturesOnly[]>>().toEqualTypeOf<"sso">();
    type UnionShapes = {
      readonly id: string;
      readonly revision: string;
      readonly features?: readonly "f"[];
      readonly allowances?: { readonly a: number } | { readonly b: number };
    };
    expectTypeOf<FeatureOf<readonly UnionShapes[]>>().toEqualTypeOf<"f" | "a" | "b">();
    type Mutable = { id: string; revision: string; features?: "m1"[]; allowances?: { m2: number } };
    expectTypeOf<FeatureOf<Mutable[]>>().toEqualTypeOf<"m1" | "m2">();
    // A Record of literal keys is not widened to string just because a loose plan fits it.
    type RecordCaps = {
      readonly id: string;
      readonly revision: string;
      readonly allowances?: Readonly<Record<"seats", number | null>>;
    };
    expectTypeOf<FeatureOf<readonly RecordCaps[]>>().toEqualTypeOf<"seats">();
  });

  it("lists every catalog feature in catalog order for paywall and settings screens", () => {
    const override = { tenantId: "acme", feature: "audit", effect: "deny" as const };
    expect(
      acme.listFeatures({
        subscription: { ...subscription, revision: "2" },
        overrides: [override],
      }),
    ).toEqual([
      { status: "denied", feature: "exports", reason: "feature_unavailable" },
      { status: "allowed", feature: "seats", reason: "plan", cap: 20 },
      { status: "denied", feature: "audit", reason: "override_deny" },
    ]);
    expect(acme.listFeatures({ subscription: null }).map(({ reason }) => reason)).toEqual([
      "no_subscription",
      "no_subscription",
      "no_subscription",
    ]);
  });

  it("expires trials and paid access at the exclusive boundary of the injected clock", () => {
    const { entitlements, clock } = createTestEntitlements({ plans });
    const tenant = entitlements.forTenant("acme");
    for (const status of ["trialing", "active"] as const) {
      clock.set("2026-01-01T00:00:00Z");
      const snapshot = {
        subscription: { ...subscription, status, endsAt: "2026-01-02T00:00:00Z" },
      };
      clock.set("2026-01-01T23:59:59.999Z");
      expect(tenant.check({ feature: "seats", ...snapshot }).status).toBe("allowed");
      clock.advance(1);
      expect(tenant.check({ feature: "seats", ...snapshot }).reason).toBe(
        status === "trialing" ? "trial_expired" : "subscription_expired",
      );
    }
    expect(
      tenant.check({ feature: "seats", subscription: { ...subscription, status: "canceled" } })
        .reason,
    ).toBe("canceled");
    expect(tenant.check({ feature: "seats", subscription: null }).reason).toBe("no_subscription");
  });

  it("lets one current tenant override grant standalone access or revoke a plan grant", () => {
    const grant = { tenantId: "acme", feature: "seats", effect: "grant" as const, cap: 4 };
    const deny = { ...grant, effect: "deny" as const };
    expect(acme.check({ feature: "seats", subscription: null, overrides: [grant] })).toMatchObject({
      status: "allowed",
      reason: "override_grant",
      cap: 4,
    });
    expect(acme.check({ feature: "seats", subscription, overrides: [deny] }).reason).toBe(
      "override_deny",
    );
    const lapsed = { ...deny, expiresAt: new Date("2026-06-01T00:00:00Z") };
    expect(acme.check({ feature: "seats", subscription, overrides: [lapsed] }).reason).toBe("plan");
    expect(
      acme.check({ feature: "seats", subscription, overrides: [{ ...deny, feature: "other" }] })
        .reason,
    ).toBe("plan");
    expect(() => acme.check({ feature: "seats", subscription, overrides: [grant, deny] })).toThrow(
      invalid("overrides.1.feature", "duplicate_live_override"),
    );
  });

  it("rejects foreign subscription and override records with INVALID_INPUT", () => {
    const grant = { tenantId: "acme", feature: "seats", effect: "grant" as const };
    expect(() =>
      acme.check({
        feature: "seats",
        subscription: { ...subscription, tenantId: "foreign" },
        overrides: [grant],
      }),
    ).toThrow(invalid("subscription.tenantId", "tenant_mismatch"));
    expect(() =>
      acme.check({
        feature: "seats",
        subscription,
        overrides: [grant, { ...grant, tenantId: "foreign", feature: "other" }],
      }),
    ).toThrow(invalid("overrides.1.tenantId", "tenant_mismatch"));
  });

  it("copies the catalog and rejects invalid revisions and caps with INVALID_INPUT", () => {
    const mutable = { id: "pro", revision: "1", allowances: { seats: 7 } };
    const pinned = createEntitlements({ plans: [mutable] }).forTenant("acme");
    mutable.allowances.seats = 2;
    expect(pinned.check({ feature: "seats", subscription })).toMatchObject({ cap: 7 });
    expect(() => createEntitlements({ plans: [mutable, mutable] })).toThrow(
      invalid("plans.1.revision", "duplicate_revision"),
    );
    for (const cap of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        createEntitlements({ plans: [{ ...mutable, allowances: { seats: cap } }] }),
      ).toThrow(invalid("plans.0.allowances.seats", "not_nonnegative_safe_integer"));
      expect(() =>
        acme.check({
          feature: "seats",
          subscription,
          overrides: [{ tenantId: "acme", feature: "seats", effect: "grant", cap }],
        }),
      ).toThrow(invalid("overrides.0.cap", "not_nonnegative_safe_integer"));
    }
    for (const allowances of [new Map([["seats", 2]]), new Date()]) {
      expect(() =>
        createEntitlements({
          plans: [
            {
              id: "pro",
              revision: "1",
              allowances: allowances as unknown as Record<string, number>,
            },
          ],
        }),
      ).toThrow(invalid("plans.0.allowances", "not_record"));
    }
  });

  it("fails closed on malformed provider state, dates, or clock", () => {
    const checkRaw = (raw: unknown) =>
      acme.check({ feature: "seats", subscription: raw as EntitlementSubscription });
    expect(() => checkRaw({ ...subscription, status: "past_due" })).toThrow(
      invalid("subscription.status", "unknown_status"),
    );
    expect(() => checkRaw({ ...subscription, status: "trialing" })).toThrow(
      invalid("subscription.endsAt", "required_for_trial"),
    );
    expect(() => checkRaw({ ...subscription, endsAt: "tomorrow" })).toThrow(
      invalid("subscription.endsAt", "invalid_instant"),
    );
    expect(() => checkRaw({ ...subscription, endsAt: 1_767_225_600_000 })).toThrow(
      invalid("subscription.endsAt", "invalid_instant"),
    );
    const broken = createEntitlements({ plans, clock: { now: () => new Date(Number.NaN) } });
    const error = (() => {
      try {
        broken.forTenant("acme").check({ feature: "seats", subscription });
      } catch (caught) {
        return caught;
      }
    })();
    expect(isEntitlementsError(error, "INVALID_INPUT")).toBe(true);
    expect(() => acme.check({ feature: "" as "seats", subscription })).toThrow(
      invalid("feature", "empty"),
    );
  });
});
