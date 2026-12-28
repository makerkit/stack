# @makerkit/change-history

## 1.1.3

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [f578df4]
- Updated dependencies [3843385]
  - @makerkit/stack-kit@1.1.3

## 1.1.1

### Patch Changes

- Re-release the four 1.1.0 packages with resolved workspace and catalog dependency specifiers. No runtime or schema changes.
- Updated dependencies
  - @makerkit/stack-kit@1.1.1

## 1.1.0

### Minor Changes

- fabed11: Add `@makerkit/change-history`, which records every change to a tenant's records once, attributed, ordered and erasable, inside the host's PostgreSQL transaction. `record()` claims an idempotency key (stored as a keyed hash), checks the record's version, runs the host's write and stores the revision and a feed entry in one savepoint, returning `recorded`, `replayed`, `stale`, `erased` or `unavailable`. `changesSince` reads a feed ordered by writing transaction that never skips a change committed out of order, with named readers that move only on `acknowledge`. Snapshots record what a decision saw and later report the changes it missed and the cited records that changed or were erased. Prepared changes expire, run once and recheck their pinned versions under lock before the host's effect runs. `erase` and `redact` remove record text from every library row and keep a tombstone. `sweep` purges old replay keys, `eraseTenant` deletes a tenant in batches, and `createTestChangeHistory` and `assertHeadsMatch` from `@makerkit/change-history/testing` run the real migrations on PGlite.

### Patch Changes

- Fix public distribution of Change History and Public Intake: publish verified pnpm-packed archives with resolved dependency versions, and reject unresolved workspace or catalog references and failing clean npm consumer installs before upload.
- Updated dependencies [fabed11]
  - @makerkit/stack-kit@1.1.0
