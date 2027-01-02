# MakerKit Stack changelog

## Unreleased

[Try eight source previews](README.md#source-previews) with local data and a simulated provider. The [newsletter app](libraries/segments/README.md#run-the-newsletter-example) combines all eight from event ingestion to trial conversion.

- [Events](libraries/events/README.md) · Record versioned business activity with bounded ingestion, corrections, replay, erasure and optional profile resolution.
- [Consent](libraries/consent/README.md) · Record scoped preferences and suppression evidence and recheck permission before sending.
- [Segments](libraries/segments/README.md) · Evaluate static and dynamic audiences from Views and Events, persist transitions and freeze reviewed recipients.
- [Analytics](libraries/analytics/README.md) · Measure attribution, funnels, cohorts and experiments with reproducible event revisions and holdouts.
- [Campaigns](libraries/campaigns/README.md) · Add optional PostgreSQL reviews and a Messaging adapter for durable dispatch, recovery, capacity and receipts.
- [Rules](libraries/rules/README.md) · Add typed decision tables, priority and scoring, versioned publication and historical simulation.
- [Reporting](libraries/reporting/README.md) · Query scoped metrics, precise comparisons, calendars, drill-downs and checkpointed rollups.
- [Views](libraries/views/README.md) · Add in-memory and relationship predicates, calendar periods, query budgets, cursor pagination and shared saved views.

- **Views validation** rejects malformed field catalogs, partial matches against string allowlists and asynchronous value validators.

- **[Views](libraries/views/README.md)** is available as a source preview. Validate filter groups and saved queries without a database, or use `@makerkit/views/drizzle` to select the same records for a table, board and totals. Map your own fields, allowed operators, sort keys and time zones. Keep your existing URLs and storage with `compileWhere`.
- **[Pipeline example](libraries/views/examples/pipeline.ts)** shows how to filter exact amounts in cents, scope reads to one team and count every match while displaying a single page. Views requires no schema changes.

## 2026-12-28

- **[TypeScript workspaces](README.md#using-typescript-source-in-a-workspace)** can import Stack libraries and their public subpaths without a build. Enable `source` in TypeScript and your bundler. Each library exposes `typecheck` and `test:unit` for the host runner. The Booking Postgres adapter now handles pagination without Node’s `Buffer` and accepts existing cursors. npm installs keep the compiled JavaScript, declarations and Booking CLI.
- **[Messaging](libraries/messaging/README.md)** is a new library for contacting customers without app accounts. Schedule a reminder or replace a whole batch by version. Check consent before each attempt, set a deadline and limit how often a recipient hears from you. Use your own sender or the Twilio and Resend adapters. Only an explicit `ChannelUnavailableError` before acceptance permits fallback. Report a coded refusal with `MessageRejectedError`, list failed or unknown messages across subjects and resolve uncertain submissions without sending again.
- **[Booking](libraries/booking/README.md)** supports time off, including open-ended closures, without creating bookings or spending quotas. List several resources in one call and reschedule a closure without losing its ID. Set `policy.gapMinutes` on scheduled staff calls for single-seat resources. The extra gap applies once between bookings, on top of their stored buffers.
- **[Booking calendars](libraries/booking/README.md#calendar-and-scheduling)** can show remaining seats and exclude times when a host is busy on an external calendar. Staff can preview unsaved hours and booking rules, catch stale edits when saving, and load several resource lanes in one paged query. After a lost response, `bookings.reconcile` looks up the committed booking or series by tenant, operation and key without repeating the write. The application must verify the actor and original request.
- **[Shared Inbox](libraries/shared-inbox/README.md)** adds opt-in delivery claims, provider receipts, retries after confirmed failures and tracking for replies sent outside the queue. List expired sends, authorize each delivery method and retry failed receipts. Check `retryable` before offering a resend. Late acceptance, delivery or read receipts can cancel queued retries. Legacy jobs without a job key keep using `reportDelivery`.
- **[Stack Kit](libraries/stack-kit/README.md)** serializes work across `fromPg` wrappers for the same client so a worker cannot read another transaction's uncommitted messages.

### Upgrade notes

- [Upgrade Booking](libraries/booking/README.md#upgrade-booking) packages together. Resource blocks require migrations through version 3 and server access to `resource_blocks`. The calendar features need no additional migration. Custom adapters must support `multiResourceList` before using `bookings.list({ resourceIds })`.
- For Shared Inbox, drain older delivery writers including webhook consumers and retry handlers, apply migrations through version 3, key managed jobs by tenant and job key, then enable `managedDeliveries`. Drain legacy jobs on their original path.

## 1.1.2

- **Distribution.** Updated the package versions of Change History, Conversations, Public Intake and Stack Kit to 1.1.2. No runtime or schema changes.
- **[Workflows](libraries/workflows/README.md)** lets customers publish automation rules without redeploying the application. New events use the active version. In-flight runs keep their original graph, and replaying an event returns its existing run IDs. Register permitted actions on the server and apply [migration 1](libraries/workflows/packages/postgres/README.md) before accepting events.
- **Execution and recovery.** Use the local driver or the optional Cloudflare interpreter. Persist approval decisions and signals in one transaction, inspect attempts and [recover interrupted work](libraries/workflows/docs/operations.md). Remote effects need a stable idempotency key. The engine stops for review when an unsafe effect has an unknown outcome.

## Booking 1.1.0

- **Historical appointments.** Name the actual round-robin host with `resourceId` to keep the next turn unchanged. Use a transactional executor. Series moves reject scheduling overrides on retries.
- **Staff corrections.** After authorizing staff in your app, use [`client.staff()`](libraries/booking/README.md#book-a-walk-in-and-correct-its-time) to preview, move or cancel a started booking with `allowStarted`. A move keeps the booking ID and history.
- **Hours and duration.** [Supply a policy for one call](libraries/booking/packages/booking/README.md#server-scheduling-options) to use hours from your own calendar or change the length of a visit. Stored settings stay unchanged.
- **Walk-ins.** Manual placement accepts an in-progress visit outside public hours. To [record a visit after it ends](libraries/booking/packages/booking/README.md#record-a-visit-after-it-ends), staff can opt into `allowEnded: true`. Conflicts, buffers, capacity, limits and approval deadlines still apply.

Upgrade the Booking packages you use together. No database migration is required. Existing calls keep their scheduling rules. See [upgrading Booking](libraries/booking/README.md#upgrade-booking) for adapter and client requirements.

## 1.1.1

- **Distribution.** Re-release Stack Kit, Change History, Conversations and Public Intake with resolved dependency specifiers. No runtime or schema changes. Use 1.1.1 instead of the malformed 1.1.0 npm artifacts.

## 1.1.0

- **Public Intake.** Guards for anonymous form submissions and other public writes.
- **Change History.** Transactional revision history, version checks, change feeds and confirmed writes.
- **Stack Kit.** Drizzle executor for node-postgres, postgres.js and PGlite. Use `renderSql` with `statementSeparator` for Drizzle migration files.
- **Conversations.** Optional [staff message metadata](libraries/conversations/README.md#staff-message-metadata) with atomic updates and a separate migration set.
- **Distribution.** Re-release Public Intake and Change History with resolved npm dependencies. Validate packed manifests and install the release archives in a fresh npm project before upload.

Upgrade `@makerkit/public-intake` and `@makerkit/change-history` to 1.1.0 if you use them.
Upgrade `@makerkit/stack-kit` for Drizzle support and `@makerkit/conversations` for message
metadata. All other packages remain at 1.0.0.
Booking and Forms each keep a shared version within their family.

## 1.0.0

Initial release · Prepared 2026-12-17

Stack brings 14 TypeScript libraries and their shared foundation, Stack Kit,
to a single [MIT-licensed](LICENSE) release. The initial 27 npm packages
shared one version. Install only the services, adapters, and test helpers your
application uses.

Start with the [clinic example](README.md#try-an-example) to book a clinician and
an exam room together, or [meter AI credits](libraries/usage-metering/examples/README.md)
to combine plan limits, reservations, and usage records.

### Added

- **Scheduling.** [Booking](libraries/booking/README.md) finds available slots,
  holds them temporarily, and books people, rooms, or equipment. Schedule
  recurring meetings, rotate hosts, or reserve seats in a shared session.
- **Forms and files.** Publish versioned [forms](libraries/forms/README.md),
  save drafts, and collect submissions. [Files](libraries/files/README.md)
  supports resumable uploads to R2 or S3-compatible storage and verifies
  file contents before attachment.
- **Data operations.** Preview CSV [imports](libraries/imports/README.md)
  and track each row in a [bulk operation](libraries/bulk-operations/README.md).
  Resume interrupted imports and [CSV exports](libraries/data-exports/README.md)
  from the last checkpoint.
- **Plans and usage.** [Entitlements](libraries/entitlements/README.md)
  resolves plan features and tenant overrides. [Limits](libraries/limits/README.md)
  reserves and settles allowances. [Usage Metering](libraries/usage-metering/README.md)
  records usage in an append-only ledger and reports totals by UTC day.
- **Team workflows.** [Conversations](libraries/conversations/README.md)
  keeps ordered threads on product records. [Shared Inbox](libraries/shared-inbox/README.md)
  adds assignment and waiting states. Use [Approvals](libraries/approvals/README.md)
  to review a specific version of a reply or another record before acting on it.
- **Delivery.** [Notifications](libraries/notifications/README.md) saves an
  inbox item and queues its email in one transaction.
  [Integrations](libraries/integrations/README.md) signs outgoing webhooks,
  tracks delivery attempts, and deduplicates incoming events.
- **Shared infrastructure.** [Stack Kit](libraries/stack-kit/README.md)
  provides typed errors, cursors, retry policies, PostgreSQL migrations, and
  adapters for node-postgres, postgres.js, and PGlite. Libraries can share
  an application transaction and run their migrations in local PGlite tests.

### Forms and survey workflows

- Build conversational forms with grouped screens, answer recall, localized
  questions, deterministic ordering, and opt-in prefills. Register `surveyFields`
  to use rankings and matrices. A route can include up to 100 steps.
- Publish reusable questions, choice sets, and lookup snapshots per tenant.
  Pin field versions when publishing and verify dependent selections against
  the submitted answers, including answers in repeat rows.
- Recover drafts after retries and pause autosave if recovery storage fails.
  A `superseded` rebase result tells the client to load the migrated draft.
  Reviewers and exports retain opaque lookup IDs.

### Upgrading from a preview

For a new installation, follow [database setup](README.md#database-setup).
Existing preview users should back up their data and check the migration ledger
before running the release migrations. Never overwrite a recorded checksum.

- **Booking, Integrations, and Usage Metering** have different checksums from
  versioned previews. Install into fresh schemas and transfer the data you need.
- **Forms** has a single initial migration including the field library. Follow
  the [installation and baseline guide](libraries/forms/packages/postgres/README.md#version-1-installation)
  for untracked previews. Use a fresh schema for disposable databases with an
  older checksum. Upgrade readers and collector endpoints before enabling new
  fields. Pass `customFields` to `evaluatePrivateScores` when evaluating custom
  answers.
- **Shared Inbox** depends on Conversations. Install Conversations first.
  Earlier inbox previews may have a different checksum for the first migration.
  See the [inbox setup guide](libraries/shared-inbox/README.md).
- **Entitlements** uses tenant-scoped clients, versioned plans, and typed
  decisions. See the [API migration guide](libraries/entitlements/MIGRATING.md).
