# LLM credit drawdown

Use [the example](llm-credit-drawdown.ts) with `@makerkit/limits`, `@makerkit/usage-metering`, and PostgreSQL. Apply both libraries' `migrations` once. Supply a stack-kit executor with transactions and the monthly allowance of each authenticated tenant's plan. To derive that allowance from plans and overrides, see [enforcing a usage allowance](../../entitlements/README.md#enforcing-a-usage-allowance) in Entitlements.

The example exports `llmCredits({ executor, monthlyCredits })`. Its `forTenant(tenantId)` returns `availability()`, `reserve(key, maxCredits)`, `settle(receipt)` and `releaseUncharged(key)`, where a receipt is `{ key, maxCredits, actualCredits, occurredAt }`.

1. Persist a stable request key, its priced maximum in integer credits, and the provider request identifier. Call `reserve` with the maximum before dispatch and dispatch only on `{ status: "held" }`. An exhausted allowance throws `LIMIT_REACHED`. On a duplicate reservation, recover the existing request and reuse its provider idempotency key where supported. Avoid blindly issuing a second generation.
2. Enforce the reserved budget with a provider output cap and server-owned pricing. Record the original outcome, observation time, and final charge. Call `settle` with that same receipt on retry. Limits releases the unused credits and Metering records the actual charge in the same transaction. A zero-cost success settles at zero and records no usage event. `settle` rejects a receipt whose charge exceeds its maximum, and a retry whose charge or time differs from the recorded receipt throws `KEY_CONFLICT` and changes nothing.
3. Call `releaseUncharged` after a definitive uncharged outcome. If the provider outcome is unknown, leave the hold in place and reconcile the existing request before the example's 15-minute hold expires. A settlement after expiry still records the charge, flagged late, and returns `{ status: "expired", recorded: true }`; treat it as a signal to review the reconciliation delay.

This is an included monthly allowance. Limits attributes the charge to the reservation's month. Metering groups events by the provider receipt's occurrence time, so a request that crosses midnight UTC at month-end can appear in different months. Use an explicit billing-period attribution policy if the two reports must align. Purchased balances, rollover, and expiring grants belong in a credit wallet.

The package's `test:postgres` script runs the example against PostgreSQL; see [Verification](../README.md#verification).
