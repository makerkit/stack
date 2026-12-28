# @makerkit/shared-inbox

## 1.1.0

### Minor Changes

- f578df4: Add opt-in delivery claims, provider receipts, confirmed-failure retries and externally sent replies.
  Recover expired leases with `deliveries.list`, authorize each method separately and retry confirmed failure receipts. Use `retryable` and `priorReceiptStatus` to explain retry eligibility. Late acceptance or delivery can cancel a queued retry. Provider errors accept code-only and normalized details. Drain older delivery writers, apply migrations through version 3, route managed jobs by their job key and enable `managedDeliveries` on the store.
  Existing deliveries keep their original reporting API.

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [f578df4]
- Updated dependencies [3843385]
  - @makerkit/stack-kit@1.1.3
  - @makerkit/conversations@1.1.3
