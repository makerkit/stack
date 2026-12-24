# @makerkit/booking-postgres

## 1.1.0

### Minor Changes

- Manual placement checks the end of the visit after lock waits unless staff opt into `allowEnded: true`. With an injected adapter clock, use a transactional executor such as `fromPg(pool)`. Query-only executors can use database time. No migration is required.

### Patch Changes

- Updated dependencies [dd150a1]
  - @makerkit/booking@1.1.0
