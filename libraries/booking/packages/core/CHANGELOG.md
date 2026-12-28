# @makerkit/booking-core

## 1.2.0

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [f578df4]
- Updated dependencies [3843385]
  - @makerkit/stack-kit@1.1.3

## 1.1.0

### Minor Changes

- Use `assertCanRescheduleBookingForStaff` to permit corrections after the start and `validateBookingRequestForStaff` for manual placement. With manual placement, `allowEnded: true` skips only the end cutoff and preserves both conflict checks. The original guards keep their signatures and scheduling rules.
