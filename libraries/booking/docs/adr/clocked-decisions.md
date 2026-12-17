# Proposal for injected clocks and transactional decisions

PostgreSQL can read its own clock under the write lock. An application clock can advance
while a command waits for a connection, a row or a retry. The database cannot call it.

For an injected clock, sample on each attempt and recheck successful hold creation,
confirmation and approval before releasing the command's transaction or savepoint.
A missed deadline rolls back the command, including its claim and event. Replaying a
committed decision still returns the booking. Keep the database-clock path unchanged.

An executor with only a query method commits before application code can check the
result. Refuse these clocked commands with `VALIDATION_FAILED/transaction_unsupported`
there. Use a transactional executor or omit the adapter clock. Falling back to database
time silently would mix real and simulated dates.

The initial command function also serializes default schedule removal with resource
upserts. This change preserves the wire format.
