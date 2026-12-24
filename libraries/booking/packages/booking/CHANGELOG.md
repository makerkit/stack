# @makerkit/booking

## 1.1.0

### Minor Changes

- After checking staff permissions, call `client.staff()` to move or cancel started bookings, set hours and duration per call, or record a walk-in. For visits that have ended, pass `allowEnded: true` with manual placement. A move also requires `allowStarted: true`. Existing calls keep their scheduling rules. Upgrade the Booking packages you use together. Full `BookingClient` test doubles need a `staff()` method.

### Patch Changes

- Updated dependencies [dd150a1]
  - @makerkit/booking-core@1.1.0
