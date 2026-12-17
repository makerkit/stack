# Reference workflow acceptance tests

The lead qualifier, vendor onboarding, paid registration, and structured-product term sheet are runnable backend examples in the PostgreSQL integration suite. They use literal definitions checked with `defineForm()`, the Forms service, and the Drizzle adapter. The app owns its resume tokens, review tasks, delivery records, payment records, and term-sheet ledger. The test harness installs those tables in its disposable schema. An application would manage its own tables through its migrations.

Build the SDK and run the workflows against a disposable PostgreSQL database.

```sh
pnpm exec vp run -r build
STACK_TEST_DATABASE_URL=postgres://forms:forms@localhost:5432/forms \
  pnpm --filter @makerkit/forms-drizzle test:integration --testNamePattern 'reference workflow'
```

## Branching lead qualifier

The [lead qualifier](../packages/drizzle/test/reference/lead-qualifier.ts) opens with a content-only welcome page, captures the work email at the contact checkpoint, and pins the hidden campaign to the draft. The draft, captured answers, receipt, and app resume token commit in one transaction. A retry returns the original draft receipt and the same token. Resume checks the tenant and collector, then loads the draft, pinned publication, and progress through one SDK read.

The test republishes the form with a different outcome for the same inputs. The resumed collector saves the remaining answers and previews through `getProgress()`, which uses the stored campaign. Finalization returns the same outcome. The reviewer export contains the original revision and active answers. The editor can independently preview a newer definition with mock context through `validateFinalAnswers()`.

The app authors the checkpoint and issues the resume token. Forms validates and persists the capture. One region field exposes market-specific options. The test switches markets, verifies that the saved region becomes invalid for finalization, and switches back to reuse the retained selection. Review exports keep one region ID. The example still relies on the host to authenticate the visitor, expire and delete resume tokens.

## Vendor onboarding and review

The [vendor onboarding example](../packages/drizzle/test/reference/vendor-onboarding.ts) saves company information, publishes a new revision with a required tax ID, and resumes the original draft against its pinned revision. It collects two contacts and verifies that the vendor owns the uploaded certificate. The acceptance policy writes one review task in the same transaction as finalization. A refused upload leaves the draft unchanged, and a retry after success returns the original receipt.

The application assigns international vendors to compliance and domestic vendors to procurement. A reviewer can request a correction, which authorizes the vendor to submit an amendment against the latest revision. The original review task and answers remain readable. Competing approval and rejection requests update the amended submission's review task through one conditional write. The winning decision and its delivery record commit together.

Run the example to verify the database workflow. In Void, resolve collector and reviewer identities at the route boundary, wire the decision write to the kit outbox, and implement file upload and download authorization. The example uses an application delivery table to exercise the transaction boundary. It leaves dispatch to the kit or another outbox integration.

To start an approval after finalization, pass the finalized submission ID to the approval workflow. Use that ID as the idempotency key so replaying the submission cannot create a second request.

The [browser example](../examples/vendor-intake/README.md) exercises a two-step vendor form with the client SDK, real HTTP routes, and PostgreSQL persistence. Its local editor can publish a conditionally visible required field, so you can compare a fresh registration with a draft pinned to an earlier revision. It provides a starting point for the respondent experience in Void.

## Paid registration

The [paid registration example](../packages/drizzle/test/reference/paid-registration.ts) calculates a ticket total with exact decimals. The application reads the quote from a finalization preview and stores the preview token with the tenant, collector, submission ID, draft version, publication revision, currency, and amount in minor units. It reuses an existing checkout for the same draft version.

The host handles provider authentication and passes the verified amount and currency to `recordVerifiedPayment()`. After recording confirmation, it calls `finalizePayment()` with the stored draft reference, preview token, and a stable request key. The Forms acceptance policy consumes the matching checkout in the finalization transaction. The public collection route only needs to accept draft saves for this workflow.

The test changes the ticket quantity after checkout, then confirms the old payment. The old checkout stays in the ledger for reconciliation and the submission remains a draft. Finalizing with a changed quote is refused. Two handlers completing the valid checkout concurrently receive the same receipt with one commit and one replay. A provider integration owns checkout creation, authenticated callbacks, and reconciliation of payments that cannot be matched to an accepted submission.

## Structured-product term sheet

The [term sheet](../packages/drizzle/test/reference/term-sheet.ts) captures decimal rates and allocations nested under each leg. Forms sums the allocation notionals exactly, includes a filtered subtotal for Book A, and uses the overall total in an outcome rule. The published definition divides and applies half-even rounding to compute the monthly amount. Preview and finalization use the same exact formula. Tests cover both tie directions and an amount above JavaScript's safe-integer range.

Each leg allows one allocation per book. A saved duplicate draft resumes with a stable error path for each conflict. Finalization leaves the draft version intact until the analyst fixes the conflict. The same book can appear under different legs.

The policy writes a ledger entry in the finalization transaction. The SDK finalizes an amendment as a separate submission and links it to a predecessor in the same tenant, form, and collector scope. The database allows one direct successor per predecessor. The reviewer can load both pinned revisions, their input snapshots, and the calculation version and recorded time for each. Approvals and order execution belong to the application.

The ledger reads the amount from the finalized SDK answers and records it with the application calculation version. The app owns its ledger and retention policy. Forms owns amendment lineage and removes linked edges on erasure.

## Verify the workflows in your integration

Use the lead qualifier to check your resume authorization and checkpoint recovery. Use the term sheet to check that your application writes roll back with a refused amendment and that reviewers can load the original and amended values against their own published revisions.
