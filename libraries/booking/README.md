# @makerkit/booking

![MakerKit Booking · @makerkit/booking](../../docs/artwork/booking/booking-wide.svg)

<!-- snippet:tested-by packages/drizzle/test/root-readme.test.ts -->

Headless booking for TypeScript apps. You describe **resources** (people, rooms,
equipment), their weekly **schedules**, and the **booking types** people can book.
The library computes available slots and creates bookings. PostgreSQL protects
exclusive resources from overlaps and enforces seat limits for shared resources.

- **No UI and no HTTP layer.** Call it from your server code, route handlers or
  server actions.
- **Multi-tenant.** Every record belongs to a tenant, and `forTenant(id)` scopes
  all calls to one.
- **DST-correct.** Schedules live in an IANA time zone. Slots are computed from it,
  including on days with skipped or repeated hours.
- **Safe under concurrency.** Database constraints protect exclusive resources.
  Atomic allocation commands enforce shared capacity.

## Application workflow

1. Configure resources, their schedules and the booking types on the server.
2. Show the open slots from `availability.list`.
3. Submit the chosen slot through `bookings.create` with a stable idempotency key.
4. If the write refuses a slot that was taken in the meantime (`SLOT_UNAVAILABLE`),
   reload availability.
5. If the response never arrives, [look up the original request](packages/booking/README.md#recover-a-lost-response)
   before offering another submission.

For a calendar editor or staff view, see [Calendar and scheduling](#calendar-and-scheduling).

Scope every call with `forTenant`, using the tenant ID from your authenticated
server context.

Use `createTestBooking()` or the memory adapter in tests, and PostgreSQL or Drizzle
in production. Apply the [Booking schema](packages/postgres/README.md) (version 3)
before creating the production client.

## Packages

| Package                      | Install it when                                                                                                                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@makerkit/booking`          | Always. It holds the client (`createBooking`), the types and errors, and a test-only memory adapter (`@makerkit/booking/memory`).                                                     |
| `@makerkit/booking-postgres` | You use PostgreSQL 14+ through `pg`, postgres.js or PGlite. It ships the SQL migrations, a `makerkit-booking` CLI and `createTestBooking()` (`./testing`).                            |
| `@makerkit/booking-drizzle`  | Your app uses Drizzle ORM. It wraps the PostgreSQL adapter and lets bookings join your Drizzle transactions. Install `@makerkit/booking-postgres` too: it provides the migration CLI. |
| `@makerkit/booking-webhooks` | You deliver booking events to HTTPS endpoints as signed webhooks, with retries and a durable cursor for each consumer.                                                                |

`@makerkit/booking-core` is the pure scheduling engine underneath. You don't need
to install it: `@makerkit/booking` re-exports its types and errors. Engine helpers such
as `expandSchedule` stay in `@makerkit/booking-core` for advanced use.

For PostgreSQL through node-postgres, install the client, the adapter, the shared
SQL executors and the driver. `createTestBooking()` also needs PGlite, an optional
peer:

```sh
pnpm add @makerkit/booking @makerkit/booking-postgres @makerkit/stack-kit pg
pnpm add -D @electric-sql/pglite
```

With Drizzle, add `@makerkit/booking-drizzle` and `drizzle-orm` as well.

## Upgrade Booking

Upgrade the Booking packages together. Apply the [PostgreSQL migration](packages/postgres/README.md#check-the-schema-at-startup)
and grant the server role access to `resource_blocks` before resuming writes.
Schema version 3 supports moving blocks in place, keeps existing bookings and protects new closures even when an older
writer submits a visit. Switch over readers before enabling closures, since older
previews cannot show them.

Ordinary calls keep their existing rules. After checking staff permissions in
your app, use [`client.staff()`](#book-a-walk-in-and-correct-its-time) for a
walk-in or [replace hours for one visit](packages/booking/README.md#server-scheduling-options).
In a transaction use `tx.staff()` on the callback client. If a test double
implements the full `BookingClient` interface, include `blocks` and `bookings.reconcile`
on both the tenant and staff clients or use the memory adapter.

The calendar features use the existing schema. For multi-resource booking lists,
upgrade the adapter before sending `resourceIds`. A custom adapter must filter
before pagination, bind the cursor to the resource set and advertise
`capabilities.multiResourceList: true`. The client rejects the filter if the
capability is missing.

With an injected PostgreSQL adapter clock, manual writes with an end cutoff need a transactional
executor such as `fromPg(pool)` to check the end time after a lock wait.
[Database time](packages/postgres/README.md#the-adapter-clock) also works with query-only executors
for that check. Recording a finished round-robin visit always requires a transactional executor
to keep the next host’s turn.

## First booking in 5 calls

`createTestBooking()` runs Booking's real PostgreSQL migrations on an in-process
PGlite database, so this needs no Docker:

```ts
import { createTestBooking } from "@makerkit/booking-postgres/testing";

const booking = await createTestBooking();
const shop = booking.forTenant("bike-shop");

const mechanic = await shop.resources.create({ kind: "person", name: "Sam" });

await shop.schedules.create({
  resourceId: mechanic.id,
  name: "Workshop hours",
  timeZone: "Europe/Berlin",
  isDefault: true,
  rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
});

const tuneUp = await shop.bookingTypes.create({
  name: "Tune-up",
  durationMinutes: 60,
  assignments: [{ resourceId: mechanic.id }],
});

const { slots } = await shop.availability.list({
  bookingTypeId: tuneUp.id,
  range: { from: "2027-03-01T00:00:00Z", to: "2027-03-02T00:00:00Z" },
});

const appointment = await shop.bookings.create({
  bookingTypeId: tuneUp.id,
  startsAt: slots[0]!.startsAt,
});

await booking.close();
```

For production, keep every call and swap the first line for a real database: run
the migrations, then `createBooking({ adapter: postgresAdapter(fromPg(pool)) })`. See
[Production setup](#production-setup).

## Quick start

This example runs entirely in memory, so you can try it without a database. The
[production setup](#production-setup) section swaps in PostgreSQL.

```ts
import { BookingError, createBooking } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";

const adapter = memoryAdapter();
const booking = createBooking({ adapter });
const clinic = booking.forTenant("clinic");

// 1. Something people can book.
const doctor = await clinic.resources.create({ kind: "person", name: "Dr. Rossi" });

// 2. When it is available: weekdays 09:00–17:00, London time.
const schedule = await clinic.schedules.create({
  resourceId: doctor.id,
  name: "Office hours",
  timeZone: "Europe/London",
  isDefault: true,
  rules: ([1, 2, 3, 4, 5] as const).map((weekday) => ({ weekday, start: "09:00", end: "17:00" })),
});

// 3. What people book: a 30-minute visit with 10 minutes to tidy up afterwards.
const visit = await clinic.bookingTypes.create({
  name: "Consultation",
  durationMinutes: 30,
  bufferAfterMinutes: 10,
  minNoticeMinutes: 60,
  assignments: [{ resourceId: doctor.id }],
});

// 4. The open slots over the next seven days.
const now = Date.now();

const { slots } = await clinic.availability.list({
  bookingTypeId: visit.id,
  range: {
    from: new Date(now).toISOString(),
    to: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
  },
});

// 5. Book the first one.
const first = slots[0];

if (!first) throw new Error("No open slots this week");

const appointment = await clinic.bookings.create({
  bookingTypeId: visit.id,
  startsAt: first.startsAt,
  attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "Europe/Rome" }],
  idempotencyKey: "checkout-4821",
});

console.log(appointment.status, appointment.startsAt, appointment.endsAt);
// For example: confirmed 2026-11-18T09:00:00.000Z 2026-11-18T09:30:00.000Z
```

The slot that was just booked, plus its 10-minute buffer, no longer appears in
`availability.list`.

The shorter examples in the rest of this guide continue from this one. They reuse
`adapter`, `booking`, `clinic`, `doctor`, `schedule`, `visit`, `slots`, `first` and
`appointment`.

## The API at a glance

`createBooking(config)` returns a service. `service.forTenant(tenantId)` returns the
client for one tenant. Take the tenant ID from your authenticated server context.
Namespace methods are asynchronous. Pass options as the second argument.

- Use `{ transaction }` to join a supported transaction. Call `bookings.createRecurring`
  and `bookings.reconcile` outside it. Series creation owns its transaction, and
  reconciliation reads committed requests.
- Use `{ expectedVersion }` on `bookings.confirm`, `approve`, `reject`, `cancel` and
  `reschedule`. [Configuration writes](packages/booking/README.md#save-changes-against-an-editor-revision)
  also accept the version the editor opened.

| Namespace      | Methods                                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `resources`    | `create`, `get`, `list`, `update`, `archive`                                                                                       |
| `blocks`       | `list` on all clients and `create`, `reschedule`, `cancel` on staff clients                                                        |
| `schedules`    | `create`, `get`, `list`, `update`, `setOverrides`, `removeOverrides`, `delete`                                                     |
| `bookingTypes` | `create`, `get`, `list`, `update`, `archive`                                                                                       |
| `availability` | `list` (open slots for a new booking), `check` (one start time), `listForReschedule` (destinations for an existing booking)        |
| `bookings`     | `create`, `hold`, `confirm`, `approve`, `reject`, `createRecurring`, `get`, `list`, `cancel`, `reschedule`, `history`, `reconcile` |
| `maintenance`  | `expireHolds`, `purgeExpiredIdempotencyKeys`                                                                                       |
| (client)       | `transaction(fn)`: run several calls atomically                                                                                    |

A `get` throws `NOT_FOUND` when the record does not exist in the tenant. A `list`
on `resources`, `blocks`, `schedules`, `bookingTypes` or `bookings` returns one page,
`{ items, nextCursor }`. Pass `nextCursor` back as `cursor` with the same filters
to read the next page; `null` marks the last one.

The options of `createBooking`:

| Option       | Default                              | Purpose                                                                                                                          |
| ------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `adapter`    | required                             | Where data lives: memory, PostgreSQL or Drizzle.                                                                                 |
| `clock`      | the system clock                     | A `Clock` (`{ now(): Date }`), such as `fakeClock()` from `@makerkit/stack-kit/testing`.                                         |
| `limits`     | `{ maxRangeDays: 62 }`               | The largest availability range a single query may ask for.                                                                       |
| `metadata`   | none                                 | `{ booking: schema }`: a [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType…) that validates booking metadata. |
| `hooks`      | none                                 | [Booking policy and post-commit callbacks](#add-booking-policy-and-notifications).                                               |
| `generateId` | UUIDv7 with a prefix, such as `bk_…` | `(prefix) => string`, to supply your own IDs. It must never return an ID twice, even after a deletion.                           |

See the service reference in the
[`@makerkit/booking` README](./packages/booking/README.md).

## Core concepts

### Time

- **Instants** are ISO 8601 strings. Every output is UTC with milliseconds:
  `"2026-11-18T09:00:00.000Z"`. Inputs take a string with `Z` or an offset, or a
  `Date`.
- **Local dates** are `"YYYY-MM-DD"`, and **wall-clock times** are `"HH:MM"`.
  `"24:00"` is allowed only as an end time.
- **Durations** are whole minutes (`durationMinutes`, `bufferAfterMinutes`).
- **Intervals** are half-open, `[start, end)`. A booking ending at 10:00 doesn't
  clash with one starting at 10:00.
- **No `Date` objects in outputs.** Store and send the strings as they are.

### Schedules and overrides

A schedule is a set of weekly rules (`weekday` 1 = Monday … 7 = Sunday) in one time
zone. Overrides replace the rules on specific dates. An empty `intervals` list
closes the day:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
await clinic.schedules.setOverrides({
  id: schedule.id,
  overrides: [
    { date: "2026-12-25", intervals: [] },
    { date: "2026-12-24", intervals: [{ start: "09:00", end: "12:00" }] },
  ],
});

// Later: reopen 25 December with its weekly hours by removing the override.
await clinic.schedules.removeOverrides({ id: schedule.id, dates: ["2026-12-25"] });
```

`setOverrides` changes only the dates you send, and `removeOverrides` removes only
the dates you name. Other overrides stay as they are. Dates are local to the
schedule's time zone.

For availability and booking, an explicit override also excludes hours that
another date would contribute through a clock change. For example, when Apia
skipped December 30, 2011, a closure on December 31 blocked hours shifted
forward from the missing day. During a rollback across midnight, even a
`00:00–24:00` override ends at the first midnight. It excludes hours projected
from the following day that would otherwise spill back onto that date.
The low-level `expandSchedule` helper still projects each nominal date separately.

### Availability is a hint, booking is the decision

`availability.list` and `availability.check` don't reserve anything. Another
request can take the slot before you call `bookings.create`. When that happens,
`create` fails with `SLOT_UNAVAILABLE`. Show the user fresh slots instead of
retrying blindly.

`availability.list` returns `{ slots }`, ordered by start. Each slot has
`startsAt`, `endsAt` and `resourceIds`. Pass `includeRemainingSeats: true` to
[show how many seats are open](packages/booking/README.md#capacity-and-seats). `availability.check({ bookingTypeId, startsAt })`
answers for one start time with `{ available, reason }`. `reason` is `null` for an
open slot, and otherwise the error code `bookings.create` would throw.

You can also ask for slots by local date in the viewer's time zone:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
await clinic.availability.list({
  bookingTypeId: visit.id,
  dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
});
```

### Close a resource or leave a break between appointments

Use [resource blocks](packages/booking/README.md#resource-blocks) for lunch, time off or an indefinite closure. A block reserves all seats and stays out of booking reports and quotas. To leave extra time between appointments, pass [`policy.gapMinutes`](packages/booking/README.md#server-scheduling-options) on each scheduled staff call. Booking adds the gap once beyond the stored buffers. Blocks need no extra break.

### Reserve a host and a room together

A booking type can require 1 to 32 distinct resources. For example,
`assignments: [{ resourceId: doctor.id }, { resourceId: room.id }]` reserves both
the doctor and the room for the full appointment. Each assignment can specify
a `scheduleId` or use the resource's default schedule.

A slot appears only when its start and end match on both schedules' grids and
both resources are free with buffers. Passing the doctor's `resourceId` to
list, check or create asserts that the doctor belongs to the type. The room
still participates. Creation reserves the entire set atomically.

Rescheduling moves the originally booked resources together. Adding a resource
to the type affects new bookings. Removing an originally booked resource from
the type prevents rescheduling that booking within that type. Cancelling releases the whole set.

Third-party adapters must support atomic plural allocation writes for
multi-resource types.

### Schedule a panel interview

Assign each required interviewer to the same booking type. Here `interviewerA`
and `interviewerB` are two `person` resources, each with their own default
schedule and time zone.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const panel = await clinic.bookingTypes.create({
  name: "Panel interview",
  durationMinutes: 45,
  assignments: [{ resourceId: interviewerA.id }, { resourceId: interviewerB.id }],
});

const { slots: panelSlots } = await clinic.availability.list({
  bookingTypeId: panel.id,
  dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
});
```

Each listed slot fits both interviewers' schedules, and creating a booking
reserves both. Pass guest details separately through `attendees` when booking.

### Rotate bookings across available hosts

Set `assignmentStrategy: "round-robin"` when an appointment needs one host
from a pool of interchangeable hosts.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const intake = await clinic.bookingTypes.create({
  name: "Intake call",
  durationMinutes: 30,
  assignmentStrategy: "round-robin",
  assignments: [{ resourceId: interviewerA.id }, { resourceId: interviewerB.id }],
});

await clinic.bookings.create({
  bookingTypeId: intake.id,
  startsAt: "2026-11-23T15:00:00.000Z",
  idempotencyKey: "intake-4821",
});
```

Availability lists each slot with its eligible hosts. Creating a booking
reserves one available host, rotating in resource ID order after the last
successful booking. Pass `resourceId` to pin the host. An idempotent retry
returns the original booking and leaves the rotation in place.

When [recording a finished visit](packages/booking/README.md#record-a-visit-after-it-ends),
pass the actual host’s `resourceId` to both the check and the create call.
The host keeps their place in the rotation. In-progress and future appointments
advance it as usual, even when `allowEnded` is enabled.

### Reserve seats in a shared resource

Set a resource’s capacity at creation. This studio can accept overlapping
bookings as long as the total number of seats in use never exceeds 12.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const studio = await clinic.resources.create({ kind: "room", name: "Studio", capacity: 12 });

await clinic.schedules.create({
  resourceId: studio.id,
  name: "Class hours",
  timeZone: "UTC",
  isDefault: true,
  rules: [{ weekday: 1, start: "14:00", end: "17:00" }],
});

const classVisit = await clinic.bookingTypes.create({
  name: "Studio class",
  durationMinutes: 45,
  assignments: [{ resourceId: studio.id }],
});

await clinic.bookings.create({
  bookingTypeId: classVisit.id,
  startsAt: "2026-11-23T15:30:00.000Z",
  seats: 3,
});
```

Pass the same `seats` count to availability list and check. The default is one.
Seat counts are independent of attendee details. Booked seats stay with the
allocation when it moves, and cancellation releases them. Capacity is fixed
for that resource, so create a new resource when a different limit is needed.

### Limit bookings per day or week

Set limits on a booking type to cap the number of active bookings across all
of its resources.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const followUp = await clinic.bookingTypes.create({
  name: "Follow-up",
  durationMinutes: 30,
  assignments: [{ resourceId: doctor.id }],
  bookingLimits: { perDay: 2, perWeek: 6 },
});
```

- **Values.** `perDay` and `perWeek` are whole numbers from 1 to 32,767. Set
  either or both.
- **Periods.** Days are UTC calendar days and weeks start Monday at 00:00 UTC,
  unless the limits name a time zone. With
  `bookingLimits: { perDay: 2, timeZone: "America/New_York" }` a day is a calendar
  day in New York and a week starts on Monday there, including the 23- and 25-hour
  days around a clock change.
- **Counting.** A confirmed booking, a pending request and a hold before its
  deadline each count once in every day or week their booked time overlaps,
  regardless of seats or buffers. A booking that ends at midnight leaves the new
  period untouched. Cancellation releases the allowance.
- **Enforcement.** Availability leaves out slots in a full period. Creating a
  booking in a full period, or rescheduling one into it, fails with
  `SLOT_UNAVAILABLE` and `details.reason: "booking_limit_reached"`.

Updating `bookingLimits` replaces the policy, including its time zone. Set it to
`null` to clear it.

### Book a recurring series

Create 2 to 52 daily or weekly occurrences in one transaction. Each occurrence
uses the initial appointment’s local time in the recurrence time zone.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const series = await clinic.bookings.createRecurring({
  bookingTypeId: followUp.id,
  startsAt: "2026-11-23T16:00:00.000Z",
  recurrence: { frequency: "weekly", count: 2, timeZone: "Europe/London" },
  idempotencyKey: "follow-up-series-4821",
});
```

The result is `{ seriesId, bookings }`, with the bookings in series order. Each
one carries the `seriesId` and its zero-based `seriesIndex`. Use the booking IDs
to move or cancel individual occurrences. A retry with the same idempotency key
returns their current state in series order.

Regular capacity and booking limits apply to every occurrence. If one occurrence
conflicts or its local time does not exist, the whole request fails without
creating a series. A local time that occurs twice when clocks go back uses the
earlier occurrence. A start skipped by a clock change fails with
`VALIDATION_FAILED`, and `error.details` names the occurrence. `seriesIndex` is
its zero-based position, `value` the missing local time and `timeZone` the
recurrence zone:

```json
{
  "reason": "nonexistent_local_time",
  "seriesIndex": 1,
  "value": "2027-03-14T02:30:00",
  "timeZone": "America/New_York"
}
```

The series owns its transaction. Call it outside `client.transaction` and
without an explicit transaction handle.

### Reserve a slot temporarily

A hold keeps a slot for a customer while they finish checkout.

| Step                 | Call                                                                         | Result                                                         |
| -------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Reserve              | `bookings.hold({ bookingTypeId, startsAt, ttlMinutes: 15, idempotencyKey })` | A booking with `status: "held"` and a `holdExpiresAt` deadline |
| Confirm              | `bookings.confirm({ id: hold.id, idempotencyKey })`                          | The same booking, `confirmed`, with its allocations            |
| Release early        | `bookings.cancel({ id: hold.id })`                                           | The booking, `cancelled`; the slot is free at once             |
| Record overdue holds | `maintenance.expireHolds()`                                                  | `{ expired }`, the number of holds moved to `expired`          |

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const abandoned = await clinic.bookings.hold({
  bookingTypeId: visit.id,
  startsAt: "2026-12-01T10:00:00.000Z",
  ttlMinutes: 15,
});
// The customer left checkout: free the slot now instead of at the deadline.
await clinic.bookings.cancel({ id: abandoned.id, reason: "Checkout abandoned" });

const hold = await clinic.bookings.hold({
  bookingTypeId: visit.id,
  startsAt: "2026-12-01T10:00:00.000Z",
  ttlMinutes: 15,
  idempotencyKey: "hold-4824",
});
// Payment went through before hold.holdExpiresAt: keep the slot.
const paid = await clinic.bookings.confirm({ id: hold.id, idempotencyKey: "confirm-4824" });

// Run on a schedule: records the expiry of holds whose deadline has passed.
const { expired } = await clinic.maintenance.expireHolds();
```

`abandoned` ends `cancelled`. `paid` is the `hold` booking with status `confirmed`.
`expired` is 0 here because no hold is overdue.

`bookings.hold` takes the same fields as `bookings.create`, plus a `ttlMinutes`
value from 1 to 1440. The deadline is never later than the slot's start.

A hold reserves its slot only until the deadline. From then on it cannot be
confirmed, availability offers the slot again, another booking can take it, and
it no longer counts toward booking limits. None of this waits for the sweep.
Confirming after the deadline fails with `INVALID_TRANSITION` and
`details.reason: "hold_expired"`.

Schedule `maintenance.expireHolds()` for each tenant to record the expiry. Until
the sweep runs, an overdue hold still reads `held`. The sweep moves it to
`expired` and adds the `expired` event to its history. It handles up to 50 holds
by default. Supply `{ limit }` to select a batch size from 1 to 100 and repeat
the sweep if more holds are due. Holds add `confirmed`, `expired` or `cancelled`
events to booking history.

The [fitness class scenario](./examples/booking-scenarios/class.ts) holds two
seats and confirms them.

### Require approval

Set `requiresConfirmation: true` when creating or updating a booking type.
`bookings.create` then returns a `pending` booking. Pending requests reserve
allocations and seats and count toward booking limits. A recurring series has
one independent approval decision per occurrence.

Authorize reviewers in your application before exposing these operations.

| Decision | Call                                                                   | When                           | Result                                                                                        |
| -------- | ---------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------- |
| Approve  | `bookings.approve({ id, idempotencyKey }, { expectedVersion })`        | Before the slot starts         | The same booking, `confirmed`, with its allocations                                           |
| Reject   | `bookings.reject({ id, reason, idempotencyKey }, { expectedVersion })` | Any time, also after the start | `rejected`; the reservation is released. The optional `reason` appears in the rejection event |
| Withdraw | `bookings.cancel({ id })`, for the requester                           | Before the slot starts         | `cancelled`; the reservation is released                                                      |

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const consult = await clinic.bookingTypes.create({
  name: "Specialist consult",
  durationMinutes: 30,
  requiresConfirmation: true,
  assignments: [{ resourceId: doctor.id }],
});

const declinedRequest = await clinic.bookings.create({
  bookingTypeId: consult.id,
  startsAt: "2026-12-02T10:00:00.000Z",
});
const declined = await clinic.bookings.reject({
  id: declinedRequest.id,
  reason: "Outside the referral area",
});

// The rejection released the slot, so a new request can take it.
const pendingRequest = await clinic.bookings.create({
  bookingTypeId: consult.id,
  startsAt: "2026-12-02T10:00:00.000Z",
});
const approved = await clinic.bookings.approve(
  { id: pendingRequest.id, idempotencyKey: "approve-4825" },
  { expectedVersion: pendingRequest.version },
);
```

Both requests start `pending`. `declined` is `rejected` and `approved` is `confirmed`.

Approving at or after the start fails with `INVALID_TRANSITION` and
`details.reason: "approval_expired"`. Deciding a booking that is no longer pending
fails with `details.reason: "approval_invalid_state"`.

- New requests require a future start, even with zero notice. Listings and checks
  enforce this rule. If a lock wait consumes the remaining window, storage refuses
  the request and rolls back its reservation, event and idempotency claim.
- Pending requests stay pending until someone acts.
- Disabling the policy affects future requests only.
- Approval types use pending reservations instead of timed holds. `bookings.hold`
  on such a type fails with `VALIDATION_FAILED` and
  `details.reason: "approval_hold_unsupported"`.

A pending request's `created` event includes `payload.status: "pending"`. Send
confirmation notifications on `approved` for these requests.

The [clinic scenario](./examples/booking-scenarios/clinic.ts) creates a pending
request and approves it.

### Add booking policy and notifications

Reuse the adapter and booking type from the quick start. This policy requires an
attendee and records the source of the booking. The after hook reads the
committed booking through the same tenant scope.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const withHooks = createBooking({
  adapter,
  hooks: {
    before: {
      "booking.create": (input) => {
        if (!input.attendees?.length) {
          throw new BookingError("VALIDATION_FAILED", "Add an attendee before booking");
        }

        return { metadata: { ...input.metadata, source: "clinic-portal" } };
      },
    },
    after: {
      "booking.created": async ({ id }, ctx) => {
        const saved = await ctx.bookings.get({ id });
        console.info("Booking committed", ctx.tenantId, saved.id, saved.status);
      },
    },
  },
}).forTenant("clinic");

const available = await withHooks.availability.list({
  bookingTypeId: visit.id,
  range: { from: first.endsAt, to: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString() },
});

const next = available.slots[0];

if (!next) throw new Error("No other slots this week");

const hookedAppointment = await withHooks.transaction((tx) =>
  tx.bookings.create({
    bookingTypeId: visit.id,
    startsAt: next.startsAt,
    attendees: [{ name: "Noah", email: "noah@example.com" }],
    idempotencyKey: "checkout-4823",
  }),
);
```

Each operation has a before hook and an after hook:

| Operation                                                   | Before hook          | After hook            |
| ----------------------------------------------------------- | -------------------- | --------------------- |
| `bookings.create`, and each occurrence of `createRecurring` | `booking.create`     | `booking.created`     |
| `bookings.hold`                                             | `booking.hold`       | `booking.held`        |
| `bookings.confirm`                                          | `booking.confirm`    | `booking.confirmed`   |
| `bookings.approve`                                          | `booking.approve`    | `booking.approved`    |
| `bookings.reject`                                           | `booking.reject`     | `booking.rejected`    |
| `bookings.cancel`                                           | `booking.cancel`     | `booking.cancelled`   |
| `bookings.reschedule`                                       | `booking.reschedule` | `booking.rescheduled` |
| `maintenance.expireHolds`                                   | none                 | `booking.expired`     |

**Before hooks** receive the normalized input and tenant-scoped booking reads.
Throw to veto the mutation. The create and hold hooks may return `{ metadata }`
to replace metadata before schema validation. Use database-backed constraints
for rules that must hold under concurrent writes.

**After hooks** receive a detached booking snapshot and tenant-scoped reads after
commit. Callback errors leave the result unchanged. Use
[signed webhooks](./packages/webhooks/README.md) for durable delivery.

A matching idempotent replay skips both kinds of hook.

Inside `client.transaction`, after hooks run when the outer transaction
commits. Use this method when the operation has an after hook, since the service
cannot observe the commit of a transaction handle created by the application.
Before hooks on a joined operation run within the caller's open transaction.
Keep before hooks safe to retry.

### Idempotency: retry without double booking

Give every `create`, `createRecurring`, `hold`, `confirm`, `approve`, `reject`,
`cancel` and `reschedule` call an `idempotencyKey` derived
from the user's action, such as a form submission ID. If the same request arrives
again within 24 hours (a double click, a network retry), you get back the same
booking and no second one is created. Reusing a key for a different request fails
with `IDEMPOTENCY_KEY_REUSED`.

For a read-only check after a timeout, call
`bookings.reconcile({ operation: "create", idempotencyKey })` with the original
operation and key. Check the actor and original intent in your application.
The lookup compares only tenant, operation and key. A committed result
identifies the booking. An unknown result
can mean the write is still running or the claim has expired. See
[recovering a lost response](packages/booking/README.md#recover-a-lost-response).

### Reschedule or cancel a booking

By default, `bookings.reschedule` moves a confirmed booking to a new start and keeps its ID,
duration, seats and resources. `bookings.cancel` releases a held, pending or
confirmed booking. Ordinary calls require a future start. At or after the start they fail
with `INVALID_TRANSITION` and `details.reason: "booking_started"`.

Bookings carry a `version`. Pass the version you last showed the user as
`expectedVersion`, and a concurrent change makes the call fail with
`VERSION_CONFLICT` instead of silently overwriting it. Here `laterSlot` is another
entry of the quick start's `slots`:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const moved = await clinic.bookings.reschedule(
  { id: appointment.id, startsAt: laterSlot.startsAt, idempotencyKey: "move-4821" },
  { expectedVersion: appointment.version },
);

await clinic.bookings.cancel(
  { id: moved.id, reason: "Patient request", idempotencyKey: "cancel-4821" },
  { expectedVersion: moved.version },
);
```

For a move picker, use `availability.listForReschedule({ bookingId, range })`. It
excludes the appointment's own allocations and quota usage while preserving its
duration, seats, and resources. Pass the returned `bookingVersion` as
`expectedVersion` when submitting the selection.

### Book a walk-in and correct its time

Authorize the staff member in your app before calling `clinic.staff()`.
Build the second argument on the server and keep it separate from the request body. Here a receptionist records a 45-minute
walk-in, then moves it to the slot freed above. The booking keeps its ID,
history and 45-minute duration. Reuse the original start timestamp on retries.

```ts
const staff = clinic.staff();
const arrivedAt = new Date().toISOString();
const walkIn = await staff.bookings.create(
  { bookingTypeId: visit.id, startsAt: arrivedAt, idempotencyKey: "walk-in-51" },
  { placement: "manual", policy: { durationMinutes: 45 } },
);

const corrected = await staff.bookings.reschedule(
  { id: walkIn.id, startsAt: first.startsAt, idempotencyKey: "correct-51" },
  { allowStarted: true, expectedVersion: walkIn.version },
);
```

- `placement: "manual"` accepts a specific time outside public hours, grid,
  notice and booking window. By default the visit must end in the future.
- To [record a visit after it ends](packages/booking/README.md#record-a-visit-after-it-ends),
  add `allowEnded: true` to manual placement. Use it on check and create.
  A move also requires `allowStarted: true`. For a finished round-robin visit,
  supply the actual host on creation. Moves keep the original host. Conflicts, buffers, capacity,
  limits and approval deadlines still apply.
- `allowStarted: true` lifts the original start cutoff for cancellation, move
  previews and moves. The new time follows normal rules unless you also request
  manual placement.
- `policy` can supply a different duration or replace hours for one call. Pass
  the same policy when listing, checking and booking. For separate host calendars
  use `policy.schedules` keyed by resource ID. See the
  [server options](packages/booking/README.md#server-scheduling-options) for supported combinations.

### Move a booking to another crew or booking type

Pass `destinationBookingTypeId` to both the preview and the write. Here
`crewAppointment` is a confirmed booking and `otherCrew` is another booking type.
The write uses the preview version and keeps the original booking ID, booked
duration, seat count, attendees and metadata. The destination type supplies the
resource assignments, schedule, buffers and booking limits.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const preview = await clinic.availability.listForReschedule({
  bookingId: crewAppointment.id,
  destinationBookingTypeId: otherCrew.id,
  dates: { from: "2026-11-23", to: "2026-11-27", timeZone: "America/New_York" },
});

if (preview.slots[0]) {
  await clinic.bookings.reschedule(
    {
      id: crewAppointment.id,
      destinationBookingTypeId: otherCrew.id,
      startsAt: preview.slots[0].startsAt,
    },
    { expectedVersion: preview.bookingVersion },
  );
}
```

A transfer moves a confirmed booking that is not part of a recurring series. The
destination type must be collective and must not require approval. A destination
conflict leaves the original booking and its allocations intact.

### Calendar and scheduling

**Find an opening.** Load the host's busy intervals on the server. Pass
[`externalBusy`](packages/booking/README.md#compare-unsaved-settings-and-host-calendars)
to the staff availability call, then refresh it before placing the booking.
Supply an empty array for a host you know is free. If the provider is unavailable,
surface the failure. A guest's private calendar can stay in the browser.

For a workshop, request [remaining seats](packages/booking/README.md#capacity-and-seats).
If two of four seats are occupied, the slot shows two seats left. A search for
three seats excludes it. For a staff calendar, pass the visible, authorized
[`resourceIds` and `range`](packages/booking/README.md#lists-and-pagination) to
`bookings.list`. An appointment using both a room and a host appears once, with
both allocations.

**Edit the schedule.** Compare saved availability with a second
`staff().availability.list` call. Supply replacement hours in `policy.schedule`
and proposed booking rules in `draft`. When the editor saves, check the
[original versions](packages/booking/README.md#save-changes-against-an-editor-revision)
of the schedule and booking type in one transaction. Reload both on
`VERSION_CONFLICT` so the editor can review the newer settings.

**Recover a reservation.** If a booking response is lost, [check the original
request](packages/booking/README.md#recover-a-lost-response). For a series,
reauthorize each ID in `seriesBookingIds` and display current bookings in the
returned order, including any cancelled occurrences.

### Booking history

Each committed booking mutation appends one event. `bookings.history({ id })`
returns them in order as `{ events }`. An event has a `type`, the instant `at`,
a `sequence` equal to the booking version after that write, and a `payload`.
The types are `created`, `rescheduled`, `cancelled`, `confirmed`, `expired`,
`approved` and `rejected`; more may be added, so keep a default branch.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const history = await clinic.bookings.history({ id: appointment.id });
// history.events, by type: created, rescheduled, cancelled
```

### Transactions

`transaction(fn)` runs several calls atomically. It commits when `fn` resolves and
rolls back when it throws. The adapter may run `fn` again after a database
deadlock, so send emails and call webhooks **after** it returns:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
const result = await clinic.transaction(async (tx) => {
  const room = await tx.resources.create({ kind: "room", name: "Room 2" });

  const hours = await tx.schedules.create({
    resourceId: room.id,
    name: "Room hours",
    timeZone: "Europe/London",
    isDefault: true,
    rules: [{ weekday: 1, start: "08:00", end: "20:00" }],
  });

  return { room, hours };
});
```

You can also make booking calls part of a transaction your app already opened, by
passing it as `{ transaction }`. Your rows and the booking then commit or roll back
together. With Drizzle that is the native `tx` (see [Drizzle](#drizzle) below).
With `@makerkit/booking-postgres` it is the executor of the open transaction: keep
the executor you gave the adapter, call `executor.transaction(async (tx) => { … })`,
run your own statements with `tx.query(sql, params)` and pass `{ transaction: tx }`
to the booking calls.
An operation with an after hook requires `client.transaction()` so the service can
observe commit. See [Transaction ownership](./packages/postgres/README.md#transaction-ownership).

### Errors

The library reports expected failures as `BookingError` with a stable `code`. Use
`isBookingError` to narrow caught exceptions and keep a default branch for new
codes. Exceptions thrown by your transaction callback or before hook propagate
with their original type.

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
import { isBookingError } from "@makerkit/booking";

// Another customer asks for the start time booked in the quick start.
const request = {
  bookingTypeId: visit.id,
  startsAt: first.startsAt,
  attendees: [{ name: "Bob", email: "bob@example.com" }],
  idempotencyKey: "checkout-4822",
};

try {
  await clinic.bookings.create(request);
} catch (error) {
  if (!isBookingError(error)) throw error;

  switch (error.code) {
    case "SLOT_UNAVAILABLE":
      // Someone else took it: reload the slots.
      break;
    case "VALIDATION_FAILED":
      // Bad input. error.details.reason and error.details.path say what and where.
      break;
    default:
      throw error;
  }
}
```

`error.toJSON()` returns a payload without stack traces or causes, which you can
send to a browser. The full table of codes and reasons is in the
[`@makerkit/booking` README](./packages/booking/README.md#errors).

## Production setup

### 1. Install the schema

The booking tables live in their own PostgreSQL schema (`booking` by default),
installed by plain SQL migrations. Don't share that schema with another Stack
library: Booking's first migration creates its own migration ledger and fails
(`MIGRATION_FAILED`, cause `42P07`) where one already exists. Run the migrations
as a deployment step, not at application startup:

```sh
makerkit-booking migrate --connection-string "$DATABASE_URL"
```

You can also run the SQL through your own tooling:

- **Your own migration tool.** `makerkit-booking sql > booking.sql` writes the
  complete script without connecting. Execute the entire script in one
  READ COMMITTED transaction on one session. With `psql`, use
  `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f booking.sql`.
- **Drizzle Kit.** `makerkit-booking export --drizzle-kit ./drizzle` writes the
  script as a custom migration in your Drizzle folder.
- **From code.** `migrate({ executor, migrations })` from `@makerkit/stack-kit/sql`
  applies the `migrations` exported by `@makerkit/booking-postgres`.

See the [PostgreSQL README](./packages/postgres/README.md#install-and-migrate) for
every option, including custom schema names.

### 2. Create the client

With node-postgres:

```ts
import { createBooking } from "@makerkit/booking";
import { postgresAdapter } from "@makerkit/booking-postgres";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { Pool } from "pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = postgresAdapter(fromPg(pool));

// Fail fast if the migrations above have not run.
await adapter.checkSchema();

export const booking = createBooking({ adapter });
```

Creating the adapter opens no connections. You own the pool and close it with
`pool.end()` at shutdown. postgres.js (including Cloudflare Hyperdrive) and PGlite
use `fromPostgresJs` and `fromPGlite` from `@makerkit/stack-kit/sql/*`: see
[Adapter and executors](./packages/postgres/README.md#adapter-and-executors).

### Drizzle

```ts
import { createBooking } from "@makerkit/booking";
import { drizzleAdapter } from "@makerkit/booking-drizzle";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

const db = drizzle(new Pool({ connectionString: process.env.DATABASE_URL }));
const adapter = drizzleAdapter(db);

await adapter.checkSchema();

export const booking = createBooking({ adapter });
```

Use `drizzle(pool)`, not a single `pg.Client`. To make a booking part of your own
write, pass the Drizzle transaction. Here `orders` is one of your own Drizzle
tables, and `accountId`, `orderId` and the booking fields come from your request
handler:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
await db.transaction(async (tx) => {
  const appointment = await booking.forTenant(accountId).bookings.create(
    {
      bookingTypeId,
      startsAt,
      attendees: [{ name, email }],
      idempotencyKey: orderId,
    },
    { transaction: tx },
  );

  await tx.insert(orders).values({ id: orderId, bookingId: appointment.id });
});
```

If the insert fails, the booking is rolled back too. Typed, read-only table
definitions for joins are exported from `@makerkit/booking-drizzle/schema`. Never
write to booking tables directly: that bypasses the overlap and history
guarantees. See the [Drizzle README](./packages/drizzle/README.md).

### Housekeeping

Idempotency keys expire after 24 hours. Their rows stay until purged. Purging is
per tenant, so a daily job calls this for each tenant, with `accountId` as the
tenant ID:

<!-- snippet:skip fragment using names from earlier examples or host code; packages/drizzle/test/root-readme.test.ts runs it -->

```ts
await booking.forTenant(accountId).maintenance.purgeExpiredIdempotencyKeys({});
```

The call returns `{ deletedCount }`. Pass `{ before }` to purge only the keys that
expired by that instant. A future cutoff cannot delete live keys.

If you use [holds](#reserve-a-slot-temporarily), run
`maintenance.expireHolds()` for each tenant on a schedule too.

Include Booking data in the host’s tenant offboarding and retention workflow. Stop new booking writes and webhook delivery for the tenant before removing its stored data.

## Limits and defaults

| Setting                    | Default                | Limit                                  |
| -------------------------- | ---------------------- | -------------------------------------- |
| Availability query range   | —                      | 62 days, or your `limits.maxRangeDays` |
| Booking window             | rolling 365 days       | 3,660 days                             |
| Booking duration           | —                      | 527,040 minutes (366 days)             |
| Slot interval              | the booking duration   | —                                      |
| Buffers and minimum notice | 0 minutes              | —                                      |
| Page size (`limit`)        | 50                     | 100                                    |
| IDs and slugs              | generated, e.g. `bk_…` | 255 UTF-8 bytes                        |
| Metadata                   | `{}`                   | a JSON object, 64 levels deep          |

## Testing your app

You have two ways to test without a database server:

- `createTestBooking()` from `@makerkit/booking-postgres/testing` runs the
  production SQL on PGlite. It takes the `createBooking` options except `adapter`,
  plus an optional `schema`. Call `close()` on the result when the test ends.
- The memory adapter is faster and needs no WASM. It is test-only: it is not
  durable and doesn't lock across processes.

Both behave like production PostgreSQL, but concurrency guarantees still need
real PostgreSQL.

For repeatable results, give the service and its adapter the same clock: the
adapter also decides time, for example when holds fall due and idempotency keys
expire. `createTestBooking({ clock })` passes the clock to its PostgreSQL adapter;
with the memory adapter, pass it yourself.

```ts
import { createBooking } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";
import { createTestBooking } from "@makerkit/booking-postgres/testing";
import { fakeClock } from "@makerkit/stack-kit/testing";

const clock = fakeClock("2026-11-16T08:00:00Z");
const booking = createBooking({ adapter: memoryAdapter({ clock }), clock });
const onPglite = await createTestBooking({ clock });
```

Call `clock.advance(ms)` to move time. A helper that seeds data for every adapter
can take an `AnyBookingClient`.

In production, omit the adapter clock to use PostgreSQL time. If you do inject a
clock into `postgresAdapter`:

- Use a transactional executor, such as `fromPg(pool)`, for holds and approvals.
  It also rechecks minimum notice and the original start after waiting for locks.
- A query-only executor can sample the injected clock only at dispatch for
  ordinary bookings, so avoid it with a clock that can advance during the
  operation.

## Not included

External calendar sync, payments, and scheduled reminders.

## Runnable examples

Explore [TypeScript booking scenarios](./examples/README.md) for a clinic,
a capacity-limited class, and recurring studio sessions. They use the public
package API and run in memory.

## Further reading

- [`@makerkit/booking`](./packages/booking/README.md): the full service reference
- [`@makerkit/booking-postgres`](./packages/postgres/README.md): migrations, CLI, drivers and transactions
- [`@makerkit/booking-drizzle`](./packages/drizzle/README.md): Drizzle integration and schema exports

## Contributing

In a fresh Stack source checkout, pnpm can warn that the local `makerkit-booking` bin
target is missing before the first build. Build `@makerkit/booking-postgres` before
invoking the CLI. Run these commands from the Stack repository root:

```sh
pnpm install --frozen-lockfile
pnpm ready
docker compose up -d
STACK_TEST_DATABASE_URL=postgres://booking:booking@localhost:5432/booking \
  pnpm exec vp run --filter "@makerkit/booking-*" --fail-if-no-match test:integration
```

The URL matches the `docker-compose.yml` service and `.env.example`. The tests
read the variable from the environment only; they do not load a `.env` file.

Read [AGENTS.md](./AGENTS.md) before changing code. It sets the package
boundaries, conventions and definition of done.
