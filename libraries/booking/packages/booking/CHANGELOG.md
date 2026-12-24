# @makerkit/booking

## 1.1.0

### Minor Changes

- Finished round-robin visits require the actual host’s `resourceId` on check and create. Recording one preserves the next turn. Series moves reject scheduling overrides on retries.
- After checking staff permissions, call `client.staff()` to move or cancel started bookings, set hours and duration per call, or record a walk-in. For visits that have ended, pass `allowEnded: true` with manual placement. A move also requires `allowStarted: true`. Existing calls keep their scheduling rules. Upgrade the Booking packages you use together. Full `BookingClient` test doubles need a `staff()` method.

### Patch Changes

- Updated dependencies [dd150a1]
  - @makerkit/booking-core@1.1.0
