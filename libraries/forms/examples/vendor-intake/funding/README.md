# Northbank Funding Desk

Northbank is a fictional campus. This example recreates the workflow described in [Formstack’s CU Denver case study](https://www.formstack.com/customer-story/cu-denver), which documents a professional-development funding form and three approval steps. The example's fields, budget threshold, and Supervisor → Department → Finance assignments are sample policy.

## Run locally

Build the Forms workspace and the separate Approvals checkout. Point Northbank at the built `@makerkit/approvals` package directory, which contains its manifest, `dist/`, and `migrations/`. The server loads `@makerkit/approvals/drizzle` and `migrations/0001_approvals.sql` from that directory. The `@makerkit/approvals` package under `libraries/approvals` in this repository ships neither, so the example needs the standalone checkout. Start the example with a disposable database on PostgreSQL 16 or later. Run the commands from `libraries/forms`.

```sh
pnpm exec vp run -r build
pnpm --dir "$APPROVALS_REPO" build

FUNDING_APPROVALS_PACKAGE="$APPROVALS_REPO/packages/approvals" \
FUNDING_DATABASE_URL="$FUNDING_DEMO_DB" \
pnpm --filter @makerkit/forms-example-vendor-intake dev:funding
```

Open [Funding Desk](http://127.0.0.1:4196/funding.html). Choose **Applicant**, enter an in-person activity, save a draft, and reload. Add an expense of at least $1,500 to see the justification requirement. Submit and use the demo role selector to advance the request as Supervisor, Department, and Finance. The applicant can follow the decision in **Track requests**.

Run the browser and API checks with the local server running.

```sh
FUNDING_DATABASE_URL="$FUNDING_DEMO_DB" \
  pnpm --dir examples/vendor-intake exec playwright test --config funding/playwright.config.ts
```

## Integration boundaries

- **Forms** owns the versioned definition, conditional fields, repeat-group validation, integer-cent total, saved drafts, and submission idempotency. The plain DOM client uses `createFormSession()`, `createFetchFormTransport()`, and `projectFormStep()`. Northbank keeps hidden values while an applicant edits or saves a draft. Before submission it uses `inspectFormAnswers()` to clear inactive paths identified by the latest preview.
- **Approvals** owns each assigned review and decision record. Northbank's service chooses the next stage and stores the current approval ID on the app’s funding request.
- **The app transaction** ties submission and the first approval together. Each later decision locks its funding request, commits the decision and state transition, and creates the next approval together. A duplicate submission uses the existing receipt and a second decision cannot advance the same stage.
- **Host responsibilities** include the real staff directory and identity, assignment policy, email notifications, and any approval links. The local example uses synthetic roles and a browser-selected demo identity. Keep it on loopback with sample data.

The useful seam is a shared transaction, plus the app’s mapping from a submission ID to an assigned review. The Forms and Approvals packages can evolve independently. Per-stage inbox queries and rendering are app code.
