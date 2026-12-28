---
"@makerkit/messaging": minor
---

Add tenant-scoped customer messaging with one-off sends, versioned reminder batches, deadlines, eligibility checks, provider receipts, history and reconciliation. Add explicit channel fallback, rolling recipient limits and optional Twilio and Resend senders. Report definitive refusals with `MessageRejectedError` and list unknown or failed submissions across subjects. Retry only after confirmed non-submission. Apply the independent PostgreSQL migration before starting workers.
