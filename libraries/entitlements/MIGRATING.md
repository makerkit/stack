# Migrating @makerkit/entitlements

## From the preview to 1.0.0

The first release follows the [Stack conventions](../../docs/conventions.md) with a tenant-scoped client, an
injected `Clock`, `Date | string` instants, and one `EntitlementsError`.

| Before (preview)                                                 | After (1.0.0)                                                                                            |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `createEntitlements({ plans, now: () => Date.now() })`           | `createEntitlements({ plans, clock: { now: () => new Date() } })`; `clock` defaults to the system one    |
| `policy.check({ tenantId, feature, subscription, overrides })`   | `entitlements.forTenant(tenantId).check({ feature, subscription, overrides })`                           |
| `feature: string`                                                | `feature` is typed from the catalog (`FeatureOf<typeof plans>`); unknown names fail to compile           |
| —                                                                | `forTenant(tenantId).listFeatures({ subscription, overrides })` decides every catalog feature            |
| `endsAt` / `expiresAt` as UTC epoch milliseconds                 | A `Date` or an ISO 8601 date-time with `Z` or an offset; numbers and other strings throw `INVALID_INPUT` |
| `{ allowed: true \| false, feature, reason }` decisions          | `{ status: "allowed" \| "denied", feature, reason }`                                                     |
| `TypeError` / `RangeError` for malformed or foreign records      | `EntitlementsError` with code `INVALID_INPUT` and `details: { path, reason }`; `isEntitlementsError()`   |
| `Entitlements` type                                              | `EntitlementsService<Feature>` and `EntitlementsClient<Feature>`                                         |
| `{ subscription, overrides }` typed by hand                      | `PolicySnapshot`                                                                                         |
| No test helper                                                   | `createTestEntitlements({ plans })` from `@makerkit/entitlements/testing`, with a settable fake clock    |
| Limits example with `postgresReservations` and `PostgresSession` | `createLimits({ allowances, store: postgresLimitsStore(executor), meters })`; see the README             |

Decisions keep the same reasons, but `allowed: true` / `allowed: false` became
`status: "allowed"` / `status: "denied"`, following the `{ status }` rule of the Stack conventions:
`{ status: "allowed", feature, reason, cap }` or `{ status: "denied", feature, reason }`. Replace
`decision.allowed` with `decision.status === "allowed"`.

## Upgrading a preview install

Entitlements owns no tables. Before switching readers, run `validateId` from
`@makerkit/stack-kit` on your catalog and every retained subscription and override.
Check tenant IDs, plan IDs, revisions, feature names and allowance keys, including those on
expired overrides. Every record in a snapshot is validated before expiry filtering.

Preview identifiers could exceed the new limit or contain control characters. Each ID must
be well-formed Unicode with 1–255 UTF-16 code units and no C0, DEL or C1 controls.
`validateId(value)` returns `null` for a compatible ID. Map incompatible values to distinct,
stable IDs in the catalog, stored records and host references together. Preserve plan
revision pins and meter identities. Do not truncate IDs. Verify decisions against the old
policy before switching readers and keep the old mapping for rollback.

Convert stored epoch-millisecond dates
when you read them, for example with `to_json(to_timestamp(ends_at / 1000.0))` in the snapshot
query, or store them as `timestamptz(3)`. Round existing microsecond timestamps to milliseconds
before encoding both the subscription and override dates as JSON, as in the README.
