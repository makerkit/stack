# MakerKit Stack

[![MakerKit Stack — TypeScript libraries for SaaS](docs/artwork/stack/stack-wide.svg)](https://makerkit.dev/docs/stack)

**TypeScript libraries for SaaS applications.** Reserve a clinician and a room
in one booking, turn a form submission into a review request, or charge a tenant
for the AI credits they actually used.

Install each library independently. Your application owns the UI, authentication,
permissions, and business rules. The libraries that persist data use your PostgreSQL
database and can commit their changes in the same transaction as your code.

[Documentation](https://makerkit.dev/docs/stack) · [Choose a library](#choose-a-library) · [Try an example](#try-an-example) · [Workflows](libraries/workflows/README.md) · [Recipes](#how-the-libraries-compose) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)

## Install Stack

Start with the package for the feature you need. For example, to try Booking in memory,
install the service and use its built-in memory adapter.

```sh
npm install @makerkit/booking
```

For a PostgreSQL application using node-postgres, add the database adapter, the
[Stack Kit SQL helpers](libraries/stack-kit/README.md#executors), and the driver.

```sh
npm install @makerkit/booking-postgres @makerkit/stack-kit pg
```

Stack packages ship as ES modules under `@makerkit`. Upgrade each library independently.
Keep Booking packages on the same Booking version and Forms packages on the same Forms
version. The two families can use different versions. See the [installation guide](https://makerkit.dev/docs/stack/getting-started/installation)
for pnpm commands and a local project that runs the guides.

## Try an example

The [clinic example](libraries/booking/examples/booking-scenarios/clinic.ts)
books a clinician and an exam room in one request. It runs in memory and checks
that both reservations survive approval.

To run it from this repository, use Node.js 24.11 or later in the 24.x line and
the pnpm version pinned in [`package.json`](package.json). No database or npm
release is required. Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm exec vp run --filter @makerkit/booking build
pnpm exec vp run --no-cache --filter @makerkit/booking-examples clinic
```

Look for `pending → confirmed` and the appointment time. Try `class` or `studio`
in place of `clinic` to explore [shared seats and recurring bookings](libraries/booking/examples/README.md).
To persist bookings, follow the [PostgreSQL or Drizzle setup](libraries/booking/README.md#production-setup).

For an example that starts with existing records, run the [Views pipeline](libraries/views/README.md#run-the-example).
Change the minimum deal value and compare one page of results with totals for the whole team.

### Source previews

[Run the newsletter app](libraries/segments/README.md#run-the-newsletter-example)
to follow a reader from an interaction to an approved send, delivery receipt
and trial conversion. The example uses an in-memory database and a simulated
provider. All eight previews work from source without a registry release.

Try the following examples locally. They use synthetic data and require no credentials.
After the frozen install above, build each package with its dependencies.

```sh
pnpm exec vp run --filter '@makerkit/rules...' --filter '@makerkit/reporting...' --filter '@makerkit/campaigns...' build
node libraries/rules/examples/support.ts
node libraries/reporting/examples/pipeline.ts
node libraries/campaigns/examples/broadcast.ts
```

- **Support.** Compare two routing revisions before confirming an assignment. Use the same [Rules](libraries/rules/README.md) API to [review expenses](libraries/rules/examples/expenses.ts).
- **Sales.** Compare a month with no sales against months with different deal counts. [Reporting](libraries/reporting/README.md) keeps the missing month on the chart and weights the average by deals closed.
- **Invitations.** Run a [Campaigns](libraries/campaigns/README.md) batch against a simulated provider. See which refusal allows a retry and which submission needs manual reconciliation.

## Choose a library

| Library                                                | Use it to                                                                                             |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| [Booking](libraries/booking/README.md)                 | Check host calendars, show open seats, reserve appointments and block time off.                       |
| [Forms](libraries/forms/README.md)                     | Publish form revisions, save drafts, and collect submissions with conditional steps.                  |
| [Views](libraries/views/README.md)                     | Apply one saved filter to a table, board and totals. Available as a source preview.                   |
| [Rules](libraries/rules/README.md)                     | Preview the first matching rule, explain overlaps and confirm the reviewed revision.                  |
| [Campaigns](libraries/campaigns/README.md)             | Process a fixed audience in batches and reconcile uncertain deliveries against reserved units.        |
| [Reporting](libraries/reporting/README.md)             | Fill missing periods and combine grouped values into counts, sums and weighted averages.              |
| [Files](libraries/files/README.md)                     | Resume private uploads to R2 or S3-compatible storage, verify the bytes, and attach files to records. |
| [Events](libraries/events/README.md)                   | Record business activity, replay history and connect optional profile identities.                     |
| [Consent](libraries/consent/README.md)                 | Apply preferences and suppressions across brands, purposes, lists and channels.                       |
| [Segments](libraries/segments/README.md)               | Keep membership current as records change or events age out, then freeze an audience.                 |
| [Analytics](libraries/analytics/README.md)             | Attribute conversions, compare cohorts, follow funnels and evaluate holdouts.                         |
| [Imports](libraries/imports/README.md)                 | Map CSV columns, preview changes, resume a run, and reconcile every row.                              |
| [Data Exports](libraries/data-exports/README.md)       | Export a snapshot to CSV in batches with checkpoints, cancellation, and expiry.                       |
| [Bulk Operations](libraries/bulk-operations/README.md) | Apply an action to a reviewed selection and report the outcome for each record.                       |
| [Entitlements](libraries/entitlements/README.md)       | Decide which features and allowances a tenant gets from its plan and overrides.                       |
| [Limits](libraries/limits/README.md)                   | Enforce an allowance, reserve capacity before work starts, and settle or release it afterward.        |
| [Usage Metering](libraries/usage-metering/README.md)   | Record usage once per event key, apply corrections, and read totals by UTC day.                       |
| [Workflows](libraries/workflows/README.md)             | Publish a customer automation, route events, wait for decisions and inspect the original run.         |
| [Approvals](libraries/approvals/README.md)             | Assign reviewers and keep a decision history for a specific version of a record.                      |
| [Change History](libraries/change-history/README.md)   | Record each change to a record once, refuse stale edits, confirm actions once and erase text.         |
| [Conversations](libraries/conversations/README.md)     | Attach ordered discussion threads to records and control who can see each message.                    |
| [Shared Inbox](libraries/shared-inbox/README.md)       | Assign conversations, review replies, claim sends and track provider receipts.                        |
| [Notifications](libraries/notifications/README.md)     | Save an inbox item and queue email delivery together, using your own sender.                          |
| [Messaging](libraries/messaging/README.md)             | Schedule customer messages, limit frequency, route fallback channels and track receipts.              |
| [Integrations](libraries/integrations/README.md)       | Deliver signed webhooks, track retries, and recognize repeated inbound deliveries.                    |
| [Public Intake](libraries/public-intake/README.md)     | Accept anonymous writes from other sites with size caps, signed tokens, rate limits and spam checks.  |

[Stack Kit](libraries/stack-kit/README.md) supplies the shared SQL adapters,
migrations, error types, clocks, cursors, and test helpers.
[Workers Outbox](https://github.com/makerkit/workers-outbox) lives in a separate repository.

The [Workflows quickstart](libraries/workflows/README.md#route-your-first-lead) runs in memory with the workspace packages. Choose [PostgreSQL](libraries/workflows/packages/postgres/README.md) for durable state and optionally [Cloudflare Workflows](libraries/workflows/packages/cloudflare/README.md) for execution.

## How the libraries compose

| Workflow                                                                | How the pieces fit                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Route a lead](libraries/workflows/docs/recipes.md#qualify-an-enquiry)  | Forms accepts the enquiry and Workflows records a run in the same transaction. A worker applies the published rules, requests an Approval when needed and posts an inbox notification.                                                           |
| [Meter AI credits](libraries/usage-metering/examples/README.md)         | Read the plan allowance with [Entitlements](libraries/entitlements/README.md#enforcing-a-usage-allowance). Reserve the maximum cost with Limits. Then settle the reservation and record the actual usage with Usage Metering in one transaction. |
| [Review a customer reply](libraries/shared-inbox/README.md)             | Shared Inbox uses Conversations for message history. Add `bindReplyApprovals` to send a specific draft through an Approvals workflow.                                                                                                            |
| [Import an uploaded CSV](libraries/files/demos/README.md)               | Verify the upload with Files, then stream it into an Imports run and keep the receipt for each row.                                                                                                                                              |
| [Review matching records](libraries/views/README.md#saved-filters)      | Use Views to find the records the caller can see. Freeze their IDs and versions for [Bulk Operations](libraries/bulk-operations/README.md) before a reviewer approves a change.                                                                  |
| [Deliver booking events](libraries/booking/packages/webhooks/README.md) | Booking writes events to its outbox. Booking Webhooks delivers them with signatures and retries.                                                                                                                                                 |

## Conventions

- **Tenant scope.** Derive the tenant ID from authenticated server context.
  Use `forTenant(tenantId)` on services that expose it. With Views, add the
  mandatory tenant condition to every query. Your app decides which
  actions the caller may perform.
- **Storage.** Choose a [SQL adapter](libraries/stack-kit/README.md#executors) for
  node-postgres, postgres.js, or PGlite. To commit a library write with your
  own changes, pass the transaction’s executor to `inTransaction(tx)`.
- **Results.** Check `status` for outcomes such as `duplicate`, `stale`, or
  `idle`. Libraries throw typed errors with stable codes for refused operations.
- **Time and pagination.** Use ISO 8601 timestamps for instants, inject a clock
  in tests, and pass opaque cursors back unchanged.

See the [Stack conventions](docs/conventions.md) for the shared contracts and
each library’s README for its package names, runtime requirements, and adapters.

### Database setup

Install only the schemas your app needs. Each PostgreSQL store starts with one
[initial migration](libraries/stack-kit/README.md#migrations). Apply Conversations before Shared Inbox because the inbox
references the conversation tables. Entitlements evaluates the subscription
snapshot your app supplies and needs no tables.

> **Upgrading from a preview?** Check the [v1 migration notes](CHANGELOG.md#upgrading-from-a-preview)
> before applying the initial schema. Some preview migrations have different
> checksums and require a fresh schema and a separate data transfer.

## Testing

For stores backed by PostgreSQL, install `@electric-sql/pglite` as a development
dependency. The test helpers run real migrations in memory. Use a real PostgreSQL
server for tests that need concurrent connections.

<details>
<summary>Test helpers by library</summary>

| Library         | Import                               | Helper                                                               |
| --------------- | ------------------------------------ | -------------------------------------------------------------------- |
| Stack Kit       | `@makerkit/stack-kit/testing`        | `createTestDatabase`, `fakeClock`                                    |
| Booking         | `@makerkit/booking-postgres/testing` | `createTestBooking`, `memoryAdapter` from `@makerkit/booking/memory` |
| Workflows       | `@makerkit/workflows-testing`        | `testWorkflow` for simulation and `createTestWorkflows` for PGlite   |
| Forms           | `@makerkit/forms-testing`            | `createTestForms`                                                    |
| Files           | `@makerkit/files/testing`            | `createTestFiles`, `memoryStorage`                                   |
| Imports         | `@makerkit/imports/testing`          | `createTestImports`                                                  |
| Bulk Operations | `@makerkit/bulk-operations/testing`  | `createTestBulkOperations`                                           |
| Limits          | `@makerkit/limits/testing`           | `createTestLimits`                                                   |
| Messaging       | `@makerkit/messaging/testing`        | `createTestMessaging`                                                |
| Notifications   | `@makerkit/notifications/testing`    | `createTestNotifications`                                            |
| Entitlements    | `@makerkit/entitlements/testing`     | `createTestEntitlements`                                             |
| Integrations    | `@makerkit/integrations/testing`     | `createTestIntegrations`                                             |
| Usage Metering  | `@makerkit/usage-metering/testing`   | `createTestUsageMeter`                                               |
| Data Exports    | `@makerkit/data-exports/testing`     | `createTestDataExports`                                              |
| Approvals       | `@makerkit/approvals/testing`        | `createTestApprovals`                                                |
| Change History  | `@makerkit/change-history/testing`   | `createTestChangeHistory`, `assertHeadsMatch`                        |
| Conversations   | `@makerkit/conversations/testing`    | `createTestConversations`                                            |
| Shared Inbox    | `@makerkit/shared-inbox/testing`     | `createTestSharedInbox`                                              |
| Public Intake   | `@makerkit/public-intake/testing`    | `createTestPublicIntake`                                             |

`@makerkit/booking-testing` provides `runConformance` for authors of a Booking adapter.

</details>

## Using TypeScript source in a workspace

When you link Stack packages into a monorepo, you can import them without building.
Keep their workspace dependencies linked too. In the consuming TypeScript project,
use NodeNext or bundler resolution and enable the `source` condition. Source files
inherit the host’s compiler options. Booking relies on `exactOptionalPropertyTypes`.
This example lets a bundler emit JavaScript while TypeScript checks the linked
libraries without ambient Node types.

<!-- source-consumer-tsconfig -->

```json
{
  "compilerOptions": {
    "module": "NodeNext",
    "customConditions": ["source"],
    "strict": true,
    "exactOptionalPropertyTypes": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "lib": ["ES2024", "DOM"],
    "types": []
  }
}
```

Use the types for your runtime. For Cloudflare Workers, set `lib` to
`["ES2024"]` and include types from Wrangler or `@cloudflare/workers-types`.
If you use Drizzle or PGlite, follow the driver's TypeScript setup. Stack uses
`skipLibCheck` for third-party declarations. TypeScript still checks linked
source files with that option enabled.

Add `source` to the bundler's existing resolution conditions. In Vite, include it
in `resolve.conditions` for the client and `ssr.resolve.conditions` for the server.
For Node processes, use `node --conditions=source`. From a workspace that depends on
`@makerkit/booking-postgres`, run the linked CLI with
`NODE_OPTIONS=--conditions=source pnpm exec makerkit-booking sql`.

Each library package exposes `pnpm run typecheck` and `pnpm run test:unit` without
a build. Packages with only integration or shared suites check their source exports
locally. The Workflows workspace runs its shared unit suite. Use the repository's
development dependencies, including TypeScript and Vite+, when running these checks.

The npm packages still use compiled JavaScript, declarations and the built CLI.
The `source` condition is available only in a checkout.

## Development

After installing dependencies, run `pnpm ready` from the repository root. It builds
the workspace, checks types, lint, formatting, README snippets, and dependency
graphs, runs unit and tooling tests, compares API reports, and validates the
packed packages in isolated consumer projects.

| Command                   | What it checks                                                                                           |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `pnpm check`              | Formatting, lint, types, package policy, CI coverage, and shared conventions.                            |
| `pnpm test`               | Unit tests against linked source and built packages.                                                     |
| `pnpm check:snippets`     | TypeScript examples in library READMEs and Forms recipes.                                                |
| `pnpm test:consumer`      | Packed Files, Imports, Bulk Operations, and Limits packages in fresh projects. Not part of `pnpm ready`. |
| `pnpm api-report --check` | Public declarations against the checked-in API reports.                                                  |
| `pnpm check:pack`         | Package contents, publint, Are the Types Wrong, and compilation of public entry points.                  |

For a single package, use `pnpm exec vp run --filter @makerkit/forms-client build`.
Vite+ builds or restores its dependencies first. For database suites, set
`STACK_TEST_DATABASE_URL` to a dedicated PostgreSQL test database and follow the
library’s verification instructions.

See [Releasing Stack](docs/releasing.md) to build local archives and verify them in a fresh project.

Before contributing, read the [review checklist](docs/review.md). Add a
[changeset](.changeset/README.md) for release-visible package changes and document
upgrade steps for breaking changes in the library’s README. Set the repository variable
`STACK_CHANGESETS_REQUIRED` to `true` in GitHub Actions to run `pnpm check-changeset` on
pull requests. It requires a new changeset when a published Booking or Forms package changes.
