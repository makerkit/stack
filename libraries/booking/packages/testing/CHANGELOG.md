# @makerkit/booking-testing

## 1.2.0

### Minor Changes

- f578df4: Reserve time off with `staff.blocks.create`, including open-ended closures. Preview and enforce extra spacing with `policy.gapMinutes` on scheduled staff calls. List a set of resources and move or resize an existing block with `staff.blocks.reschedule`. Apply Booking migrations through version 3, grant the server access to `resource_blocks` and upgrade the Booking packages together before enabling these features.

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [f578df4]
- Updated dependencies [f578df4]
- Updated dependencies [3843385]
  - @makerkit/booking@1.2.0
  - @makerkit/booking-core@1.2.0

## 1.1.0

### Patch Changes

- Updated dependencies [dd150a1]
  - @makerkit/booking@1.1.0
  - @makerkit/booking-core@1.1.0
