# Proposal — guard changes made between a Booking read and its write

Status — proposed for architecture review. Extends ADR-0011, ADR-0015 and ADR-0020.

## Decisions

- Send the schedule version read by the service on delete. Adapters must compare a
  supplied positive version under the write lock and return `version_mismatch` on
  a stale read. Preserve the unguarded low-level form for existing callers. Use a
  distinct wire version so a new guarded delete cannot silently run on old SQL.
- Ship the reviewed command function in the single pre-release `core/1` baseline.
  Verify the checksum at startup. Install into a fresh schema for an earlier
  preview with a different checksum. Preserve the original ledger and data.
- Recheck assignment eligibility and approval deadlines after lock waits. A new
  pending booking needs a strictly positive decision window. A replay returns the
  original outcome. Rejected commands leave no event, allocation, claim or cursor
  change. A confirmed move has no new approval deadline.
- Treat a maintenance cutoff as an upper bound on expired claims. Bound it by
  both clocks. A later timestamp cannot revoke a live claim.
- Keep nominal schedule expansion and its gap policy. At booking time an explicit
  closure on a real local date vetoes hours shifted onto it from a skipped date.
  Viewer searches contain only starts whose actual local date is in the request.

## Alternatives

Re-reading before deletion still leaves a race. A process-only lock cannot
coordinate separate database connections.

## Operation deadlines

Keep the single service snapshot for policy, IDs and event times. Carry the last
permitted notice instant (inclusive) and the original start of a cancelled or
moved booking (exclusive) on the command. Adapters check after replay lookup.
A missed cutoff yields `min_notice` or `booking_started`. The clocked PostgreSQL
adapter checks again on return from SQL when it owns or joins a transaction.
A query-only executor with an injected clock has only the statement sample for
ordinary commands. It cannot roll back a completed statement. Use a transactional
executor for advancing simulated clocks, or use the database clock.

For manual placement the inclusive cutoff is one millisecond before the end.
An injected clock needs a transactional executor to recheck that cutoff.
Staff recording a past visit can explicitly set `allowEnded: true` to omit
`noticeThrough`. Keep the admission versions, resource locks, allocations,
quota periods and approval deadline. A move also requires `allowStarted: true`
to omit the original start guard. Include each enabled permission in request
identity. The requested time determines occupancy and limits. The operation
clock still determines the event timestamp and claim expiry.

A recurring request carries the first start’s notice cutoff on every member.
For pending bookings that need zero notice, use the preceding millisecond.
The final command sets `completeSeries` and flushes the deferred publication
trigger after all resource locks are held. This counts a wait for the event
counter against the same deadline. A failure rolls back the whole series.
All writes that advance a stored millisecond timestamp must stay within year 9999.
Schedule IDs must never be reused after deletion because versions restart at 1.

Wire v11 distinguishes both guarded deletes and timed commands from legacy writes.
The wire version is independent of the schema version. Legacy low-level callers
may omit the timing fields.
