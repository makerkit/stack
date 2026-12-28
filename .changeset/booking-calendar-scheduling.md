---
"@makerkit/booking": minor
"@makerkit/booking-postgres": minor
"@makerkit/booking-drizzle": minor
---

- Pass `externalBusy` to trusted staff calls to check host calendars when listing and reserving times. A supplied snapshot must cover every candidate. Request `includeRemainingSeats` to show the largest party that fits.
- Compare unsaved rules with `staff().availability.list` using `draft`. Pass `expectedVersion` when editing resources, schedules, overrides and booking types to catch stale saves.
- Filter `bookings.list` by `resourceIds` before pagination. Upgrade the client and adapter together. Custom adapters must advertise `multiResourceList` after implementing the filter.
- Use `bookings.reconcile` outside a transaction to check a lost response without repeating the write. Verify the actor and original intent in the application. A committed series returns its occurrence IDs in order. An unknown result does not establish that a retry is safe.

These features require no additional schema changes.
