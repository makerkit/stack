# @makerkit/booking

## 1.2.0

### Minor Changes

- f578df4: Reserve time off with `staff.blocks.create`, including open-ended closures. Preview and enforce extra spacing with `policy.gapMinutes` on scheduled staff calls. List a set of resources and move or resize an existing block with `staff.blocks.reschedule`. Apply Booking migrations through version 3, grant the server access to `resource_blocks` and upgrade the Booking packages together before enabling these features.
- f578df4: - Pass `externalBusy` to trusted staff calls to check host calendars when listing and reserving times. A supplied snapshot must cover every candidate. Request `includeRemainingSeats` to show the largest party that fits.
  - Compare unsaved rules with `staff().availability.list` using `draft`. Pass `expectedVersion` when editing resources, schedules, overrides and booking types to catch stale saves.
  - Filter `bookings.list` by `resourceIds` before pagination. Upgrade the client and adapter together. Custom adapters must advertise `multiResourceList` after implementing the filter.
  - Use `bookings.reconcile` outside a transaction to check a lost response without repeating the write. Verify the actor and original intent in the application. A committed series returns its occurrence IDs in order. An unknown result does not establish that a retry is safe.

  These features require no additional schema changes.

### Patch Changes

- 3843385: Use the `source` condition in TypeScript and your bundler to import linked Stack packages without building. Run `typecheck` and `test:unit` from your workspace runner. npm installs keep the compiled entry points and need no configuration changes.
- Updated dependencies [3843385]
  - @makerkit/booking-core@1.2.0

## 1.1.0

### Minor Changes

- Finished round-robin visits require the actual host’s `resourceId` on check and create. Recording one preserves the next turn. Series moves reject scheduling overrides on retries.
- After checking staff permissions, call `client.staff()` to move or cancel started bookings, set hours and duration per call, or record a walk-in. For visits that have ended, pass `allowEnded: true` with manual placement. A move also requires `allowStarted: true`. Existing calls keep their scheduling rules. Upgrade the Booking packages you use together. Full `BookingClient` test doubles need a `staff()` method.

### Patch Changes

- Updated dependencies [dd150a1]
  - @makerkit/booking-core@1.1.0
