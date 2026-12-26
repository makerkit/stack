# Proposal — resource closures and transient spacing

Status — proposed for architecture review. Extends the booking admission and adapter decisions.

## Decisions

- Treat a closure as an independent reservation of the entire resource. A null end is explicit. Half-open bounds allow back-to-back use. Staff read private reasons. All previews and admissions respect active blocks, including holds, series, manual visits and transfers. Booking limits, approval records, events and the rotation cursor remain booking-only.
- Add an optional adapter extension for closure commands and reads. Its presence also promises atomic enforcement of transient gaps. Existing adapters without it retain their existing contract. Reject unsupported calls instead of silently dropping a rule.
- Check a scheduled gap once between the neighbours' buffered bounds. Extend the allocation search window in both directions and exclude the booking being moved. Blocks use normal buffered bounds. Do not store the gap, add it to quotas, change the grid or include it in replay identity. Shared seat occupancy cannot identify an adjacent booking for a particular seat, so reject this option for any participating shared resource.
- Append core migration 2. Keep the original SQL and checksum intact. Version 13 of the command envelope carries block mutations and gap admissions. Older envelopes still use the same SQL admission path. On rollback retain the upgraded function, grants and tables to keep existing blocks enforceable. Previews from legacy services can be stale, so switch over readers before creating closures.
- Claim a key before acquiring the resource lock. Use the existing tenant/resource advisory locks and a private resource row version for every active admission, including exclusive resources. At repeatable read a writer with a stale snapshot must abort and retry. Check overlaps under lock before inserting a block or accepting an allocation. The active-block GiST exclusion guards two closures. A rejected write rolls back its claim. Expired holds release at their deadline.

## Alternatives

An appointment placeholder would require a booking type, leak into reports and consume limits. Formatting a longer allocation to include the gap would change future calls, require a break beside a closure and double the distance between two padded allocations. A preview alone cannot serialize two concurrent visits separated by less than the requested gap.
