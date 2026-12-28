---
"@makerkit/shared-inbox": minor
---

Add opt-in delivery claims, provider receipts, confirmed-failure retries and externally sent replies.
Recover expired leases with `deliveries.list`, authorize each method separately and retry confirmed failure receipts. Use `retryable` and `priorReceiptStatus` to explain retry eligibility. Late acceptance or delivery can cancel a queued retry. Provider errors accept code-only and normalized details. Drain older delivery writers, apply migrations through version 3, route managed jobs by their job key and enable `managedDeliveries` on the store.
Existing deliveries keep their original reporting API.
