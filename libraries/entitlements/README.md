# Makerkit Entitlements

![MakerKit Entitlements · @makerkit/entitlements](../../docs/artwork/entitlements/entitlements-wide.svg)

Decide whether a tenant can use a feature and which allowance applies. One synchronous check works in a server action, a loader, or a background job. The inputs are an authenticated tenant ID, a subscription snapshot from your database, and any tenant overrides. The library stores nothing: your application owns the subscription and override tables.

```sh
pnpm add @makerkit/entitlements
```

The later examples reuse this `entitlements` service.

<!-- snippet:preamble -->

```ts
import { createEntitlements } from "@makerkit/entitlements";

const entitlements = createEntitlements({
  plans: [
    { id: "team", revision: "2026-01", features: ["audit"], allowances: { exports: 25 } },
    { id: "team", revision: "2026-06", features: ["audit"], allowances: { exports: 50 } },
  ],
});
```

```ts
const acme = entitlements.forTenant("acme");
const access = acme.check({
  feature: "exports",
  subscription: { tenantId: "acme", planId: "team", revision: "2026-01", status: "active" },
});
// { status: "allowed", feature: "exports", reason: "plan", cap: 25 }
```

A plan revision grants the features it lists in `features` and the features it caps in `allowances`. A subscription names a plan ID and a revision, which pins the tenant to that revision's policy. Keep each published plan revision immutable and available while subscriptions reference it. Changing a subscriber's revision opts that tenant into the new policy. The service copies the supplied catalog at creation. Build a new service when deploying a new catalog.

`feature` only accepts names the catalog lists or caps, so `check({ feature: "exprots" })` fails to compile. The names come from the catalog's literal types, so declare `plans` inline, as above, or `as const`. A catalog typed as `EntitlementPlan[]`, such as one parsed from JSON, accepts any string, and a name no plan grants is then denied at run time instead of rejected by the compiler. `FeatureOf` names the union for your own signatures:

```ts
import { createEntitlements } from "@makerkit/entitlements";
import type { FeatureOf } from "@makerkit/entitlements";

const plans = [
  { id: "team", revision: "2026-01", features: ["audit"], allowances: { exports: 25 } },
  { id: "team", revision: "2026-06", features: ["audit"], allowances: { exports: 50 } },
] as const;

type Feature = FeatureOf<typeof plans>; // "audit" | "exports"
const entitlements = createEntitlements({ plans });
```

`listFeatures(snapshot)` decides every catalog feature in catalog order, for paywalls and settings screens:

```ts
const features = entitlements.forTenant("acme").listFeatures({
  subscription: { tenantId: "acme", planId: "team", revision: "2026-06", status: "active" },
});
// [{ status: "allowed", feature: "audit", reason: "plan", cap: null },
//  { status: "allowed", feature: "exports", reason: "plan", cap: 50 }]
```

## Interpreting a decision

A decision is `{ status: "allowed", feature, reason, cap }` or `{ status: "denied", feature, reason }`. The first row that matches decides.

| Input                                        | Outcome                                                                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live explicit deny                           | Denied with `override_deny`                                                                                                                       |
| Live explicit grant                          | Allowed with `override_grant` and the grant's cap. An omitted or `null` cap grants unlimited access, including to tenants without a subscription. |
| Missing or canceled subscription             | Denied with `no_subscription` or `canceled`                                                                                                       |
| Trial or active subscription reaches its end | Denied with `trial_expired` or `subscription_expired`                                                                                             |
| Plan ID and revision pair is missing         | Denied with `unknown_plan_revision`                                                                                                               |
| Plan omits the feature                       | Denied with `feature_unavailable`                                                                                                                 |
| Plan includes the feature                    | Allowed with `plan`. An allowance entry sets its cap and grants the feature. A feature listed without an allowance has unlimited access.          |

Caps use nonnegative safe integers. A cap of zero can be displayed as a configured feature with zero capacity. A cap of `null` is explicitly unlimited.

Map stable reasons to user-facing text in your app. An unknown revision can indicate a deployment or catalog error and should reach the operator.

```ts
import type { DenialReason } from "@makerkit/entitlements";

const notices: Record<DenialReason, string> = {
  override_deny: "Exports are turned off for this workspace.",
  no_subscription: "Choose a plan to export data.",
  canceled: "Your subscription was canceled.",
  trial_expired: "Your trial has ended.",
  subscription_expired: "Your subscription has ended.",
  unknown_plan_revision: "We could not load your plan.",
  feature_unavailable: "Upgrade your plan to export data.",
};

const access = entitlements.forTenant("acme").check({ feature: "exports", subscription: null });
const notice = access.status === "denied" ? notices[access.reason] : null;
// "Choose a plan to export data."
```

## Trials and overrides

```ts
const decision = entitlements.forTenant("acme").check({
  feature: "exports",
  subscription: {
    tenantId: "acme",
    planId: "team",
    revision: "2026-01",
    status: "trialing",
    endsAt: "2027-01-15T00:00:00Z",
  },
  overrides: [
    {
      tenantId: "acme",
      feature: "exports",
      effect: "grant",
      cap: 100,
      expiresAt: new Date("2027-01-10T00:00:00Z"),
    },
    { tenantId: "acme", feature: "audit", effect: "deny" },
  ],
});
// { status: "allowed", feature: "exports", reason: "override_grant", cap: 100 }
// From 2027-01-10 the grant has lapsed and the trial's plan decides, with a cap of 25.
// From 2027-01-15 the trial has ended: { status: "denied", feature: "exports", reason: "trial_expired" }
```

A subscription is `trialing`, `active` or `canceled`. A trial requires an end. An active subscription can run indefinitely or until its optional end. A `canceled` subscription is denied at once, so to schedule cancellation, keep it active with an `endsAt` value until the effective date.

An override grants or denies one feature for one tenant until its optional `expiresAt`, with or without a subscription. Load overrides for the authenticated tenant. Keep at most one current override per tenant and feature.

`endsAt` and `expiresAt` are exclusive. At the exact expiry instant an override lapses, and the decision falls back to subscription policy. The service samples the clock once per check. Pass `createEntitlements({ plans, clock })` for a reproducible check.

Instants are a `Date` or an ISO 8601 date-time string such as `2026-07-01T00:00:00Z`, with at most millisecond precision and a `Z` or `±hh:mm` offset (`T` and `Z` in either case), between years 0001 and 9999 once the offset is applied. Other input throws `INVALID_INPUT` with reason `invalid_instant`, `missing_offset`, `sub_millisecond` or `out_of_range`, the same rules as Booking, so a decision never depends on the host time zone.

Convert provider-specific billing states to the explicit subscription union on the server. Keep membership and user authorization checks in the application.

## Invalid input

Mixed tenant records, conflicting live overrides and malformed inputs throw `EntitlementsError` with code `INVALID_INPUT` and `details: { path, reason }`, so callers can distinguish configuration errors from expected refusals. Test for it with `isEntitlementsError(error, "INVALID_INPUT")`.

```ts
import { isEntitlementsError } from "@makerkit/entitlements";

try {
  entitlements.forTenant("acme").check({
    feature: "exports",
    // A row that was loaded for another tenant.
    subscription: { tenantId: "globex", planId: "team", revision: "2026-01", status: "active" },
  });
} catch (error) {
  if (!isEntitlementsError(error, "INVALID_INPUT")) throw error;
  console.error(error.details); // { path: "subscription.tenantId", reason: "tenant_mismatch" }
}
```

Every record in a snapshot is validated, including overrides that have already expired. `createEntitlements` throws the same error for a malformed catalog, such as a repeated plan revision or a negative cap.

## Enforcing a usage allowance

Install [`@makerkit/limits`](../limits/packages/limits/README.md) for cap-checked writes, usage counters, and idempotent reservations. Read the subscription and applicable overrides together in one SQL statement. Two statements in one READ COMMITTED transaction can still see different policy versions.

When billing changes must take effect atomically with admission, take a tenant policy lock before any billing or override write and before the Limits operation. Use the same lock key on all these paths, including insertion of a previously missing override. The host lock precedes the Limits meter lock. The allowance callback reads the snapshot on the operation's executor without taking additional policy locks.

Install the Limits schema with `migrate({ executor, migrations })`. Import `migrate` from
`@makerkit/stack-kit/sql` and `migrations` from `@makerkit/limits/postgres`.

The example assumes application tables `subscription` and `entitlement_override` with
`timestamptz` dates. The query rounds both expiry fields to milliseconds before PostgreSQL
encodes them as JSON. Use `timestamptz(3)` at write time to keep every reader on that precision.

<!-- snippet:reset -->
<!-- snippet:preamble -->

```ts
import { createEntitlements, type PolicySnapshot } from "@makerkit/entitlements";
import { createLimits, windows } from "@makerkit/limits";
import { postgresLimitsStore } from "@makerkit/limits/postgres";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

const entitlements = createEntitlements({
  plans: [{ id: "team", revision: "2026-01", allowances: { exports: 25 } }],
});

// One statement, so the subscription and its overrides come from the same snapshot.
async function readPolicySnapshot(
  executor: SqlExecutor,
  tenantId: string,
): Promise<PolicySnapshot> {
  const { rows } = await executor.query<PolicySnapshot>(
    `select
       (select json_strip_nulls(json_build_object(
           'tenantId', s.tenant_id, 'planId', s.plan_id, 'revision', s.revision,
           'status', s.status, 'endsAt', s.ends_at::timestamptz(3)))
         from subscription s where s.tenant_id = $1) as subscription,
       coalesce((select json_agg(json_strip_nulls(json_build_object(
           'tenantId', o.tenant_id, 'feature', o.feature, 'effect', o.effect,
           'cap', o.cap, 'expiresAt', o.expires_at::timestamptz(3))))
         from entitlement_override o where o.tenant_id = $1), '[]') as overrides`,
    [tenantId],
  );
  return rows[0] ?? { subscription: null };
}

/** Billing writes, override writes and admissions take the same tenant lock first. */
async function lockPolicy(tx: SqlExecutor, tenantId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
    JSON.stringify(["my-app.entitlements", tenantId]),
  ]);
}

export function createExportLimits(executor: TransactionalSqlExecutor) {
  const limits = createLimits({
    // A denial must also override any more generous fallback.
    allowances: async ({ tenantId, executor: current }) => {
      const snapshot = await readPolicySnapshot(current ?? executor, tenantId);
      return entitlements
        .forTenant(tenantId)
        .listFeatures(snapshot)
        .map((access) => ({
          source: access.reason,
          limits: { [access.feature]: access.status === "allowed" ? access.cap : 0 },
        }));
    },
    store: postgresLimitsStore(executor),
    meters: { exports: { window: windows.calendarMonth("UTC") } },
  });

  return {
    limits,
    /** Admits one export inside the tenant's policy lock. Throws `LIMIT_REACHED` when denied. */
    recordExport(tenantId: string, requestKey: string) {
      return executor.transaction(async (tx) => {
        await lockPolicy(tx, tenantId);
        return limits
          .inTransaction(tx)
          .forTenant(tenantId)
          .meter("exports")
          .record({ key: requestKey, quantity: 1 });
      });
    },
  };
}
```

Call `recordExport` with the authenticated tenant and a stable request key:

```ts
import { isLimitsError } from "@makerkit/limits";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";

const executor = fromPg(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
const { recordExport } = createExportLimits(executor);

/** Resolves whether the export may start. */
async function admitExport(tenantId: string, exportRequestId: string): Promise<boolean> {
  try {
    const admission = await recordExport(tenantId, exportRequestId);
    // `duplicate` is a retry of a request that was already admitted: do not start it twice.
    return admission.status === "settled";
  } catch (error) {
    if (!isLimitsError(error, "LIMIT_REACHED")) throw error;
    // The plan denies exports, or the month's allowance is used up.
    console.warn(error.details); // { scope: "tenant", cap: 25, left: 0 }
    return false;
  }
}
```

Map a denial to an explicit zero cap so even a permissive fallback refuses new work with `LIMIT_REACHED`. An allowed feature retains its cap, including `null` for unlimited usage. Use `check` for access decisions because an allowed feature may also have a zero cap.

Handle a refusal before starting work. A `duplicate` result identifies a previous admission. For durable dispatch, insert the queue row in the same transaction and enqueue once. Join billing work and a meter operation that share a policy transaction with `limits.inTransaction(tx)`. Settings pages can read a snapshot and call `listFeatures` without taking the policy lock. Check current server state again on writes.

## Testing

`createTestEntitlements` from `@makerkit/entitlements/testing` returns the service with a fake clock that starts at `2026-01-01T00:00:00Z` and moves only when the test moves it. No database is involved.

<!-- snippet:reset -->

```ts
import type { EntitlementSubscription } from "@makerkit/entitlements";
import { createTestEntitlements } from "@makerkit/entitlements/testing";

const { entitlements, clock } = createTestEntitlements({
  plans: [{ id: "team", revision: "2026-01", allowances: { exports: 25 } }],
});
const acme = entitlements.forTenant("acme");
const subscription: EntitlementSubscription = {
  tenantId: "acme",
  planId: "team",
  revision: "2026-01",
  status: "trialing",
  endsAt: "2026-01-15T00:00:00Z",
};

acme.check({ feature: "exports", subscription }); // allowed, with a cap of 25
clock.set("2026-01-15T00:00:00Z"); // or clock.advance(14 * 86_400_000)
acme.check({ feature: "exports", subscription });
// { status: "denied", feature: "exports", reason: "trial_expired" }
```

## Verify with PostgreSQL

From the Stack root, build `@makerkit/entitlements` with the workspace packages it uses, then run the unit tests and the PostgreSQL suite against a disposable database. The suite checks that fresh admission reads the pinned revision and that a billing transaction and a concurrent admission share a consistent snapshot and lock order.

```sh
pnpm exec vp run --filter "@makerkit/entitlements..." build
pnpm --filter @makerkit/entitlements test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/entitlements test:postgres
```
