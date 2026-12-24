# @makerkit/booking-core

## 1.1.0

### Minor Changes

- Use `assertCanRescheduleBookingForStaff` to permit corrections after the start and `validateBookingRequestForStaff` for manual placement. With manual placement, `allowEnded: true` skips only the end cutoff and preserves both conflict checks. The original guards keep their signatures and scheduling rules.
