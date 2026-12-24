---
"@makerkit/booking": minor
"@makerkit/booking-core": minor
"@makerkit/booking-postgres": minor
---

After authorizing staff, use `client.staff()` to move or cancel started bookings, supply hours and duration for a single call, and place walk-ins outside public scheduling rules. Upgrade the adapter together with Booking. Manual writes with an injected PostgreSQL adapter clock require transaction support. Existing calls keep their current behavior. No database migration is required.
