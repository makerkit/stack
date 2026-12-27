# @makerkit/booking

![MakerKit Booking · @makerkit/booking](../../../../docs/artwork/booking/booking-wide.svg)

Headless, tenant-scoped booking services over a persistence adapter. Import the client from `@makerkit/booking`, adapter contracts from `@makerkit/booking/adapter`, and the test adapter from `@makerkit/booking/memory`. Production persistence is supplied by the [PostgreSQL](../postgres/README.md) or [Drizzle](../drizzle/README.md) package.

This page is the reference for the service API. The [Booking guide](../../README.md) walks through the same API by task, with a runnable example for each feature.

## Configure a client

The examples below form one sequential workflow against the memory adapter. The example clock samples the current time, rounded to seconds, and derives the next Monday for bookings. Omit the clock in production to sample the current time on every operation.

<!-- snippet:preamble -->

```ts
import { createBooking, isBookingError } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";

function addUtcDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);

  return result;
}

const exampleNow = new Date();
exampleNow.setUTCMilliseconds(0);

const daysUntilMonday = (8 - exampleNow.getUTCDay()) % 7 || 7;
const nextMonday = addUtcDays(exampleNow, daysUntilMonday);
nextMonday.setUTCHours(0, 0, 0, 0);

const visitDate = nextMonday.toISOString().slice(0, 10);
const followingDay = addUtcDays(nextMonday, 1);
const closedDate = addUtcDays(nextMonday, 7);
const purgeBefore = addUtcDays(exampleNow, 1);

const clock = { now: () => new Date(exampleNow) };
const adapter = memoryAdapter({ lockTimeoutMs: 5_000, clock });
const booking = createBooking({ adapter, clock, limits: { maxRangeDays: 62 } });
const tenant = booking.forTenant("clinic");
```

`createBooking` returns a `BookingService` whose only member is `forTenant(tenantId)`: there is no default tenant, so take the ID from authenticated server context. Construction and `forTenant` are synchronous and perform no I/O.

| Option               | Default      | Purpose                                                                                                 |
| -------------------- | ------------ | ------------------------------------------------------------------------------------------------------- |
| `adapter`            | Required     | Persistence: `memoryAdapter()` in tests, the PostgreSQL or Drizzle adapter in production                |
| `clock`              | System clock | A `Clock` (`{ now(): Date }`), sampled once per operation                                               |
| `generateId(prefix)` | UUIDv7 IDs   | Replaces the built-in ID generator                                                                      |
| `limits`             | 62 days      | `{ maxRangeDays }`, the longest availability range a query may request                                  |
| `metadata`           | None         | `{ booking: standardSchema }`, a Standard Schema that validates booking metadata                        |
| `hooks`              | None         | `{ before, after }`: policy callbacks that can veto a booking write, and notifications after it commits |

Give the memory adapter the same clock as the service so holds and idempotency keys expire on the same time line.

`generateId` must return a fresh, nonempty ID. Never reuse IDs, including after deletion. A replacement starts at version 1 and a stale version check cannot distinguish it from the original.

The metadata schema validates booking metadata once, awaits async validation, and stores its JSON-object output. Input and output types are inferred separately; reads return the stored output without transforming it again. Without a schema, metadata must still be a JSON object.

For lifecycle policies and notifications, see the [runnable hooks example](../../README.md#add-booking-policy-and-notifications).

## Resources

Resources can represent people, rooms or other bookable entities. Lists include archived records.

<!-- snippet:preamble -->

```ts
const resource = await tenant.resources.create({ kind: "room", name: "Consultation room" });
await tenant.resources.update({ id: resource.id, metadata: { floor: 1 } });
await tenant.resources.get({ id: resource.id });
const resources = await tenant.resources.list({ kind: "room", limit: 10 });
```

These rules apply to resources, schedules and booking types alike. Creates are insert-only; duplicate IDs fail with `VALIDATION_FAILED/entity_exists`. Updates patch supplied fields, replace supplied metadata as a whole, and preserve omitted fields. Services guard configuration writes with the loaded version; competing edits raise `VERSION_CONFLICT` without silently retrying the patch.

`defaultScheduleId: null` clears a resource default, unless an active booking type uses it through an assignment without its own schedule: that throws `VALIDATION_FAILED/schedule_required` with path `["defaultScheduleId"]`, checked again inside the write. Booking type writes check the same rule from the other side: an active assignment without its own schedule needs its resource's default, or `create`/`update` throw `schedule_required` with path `["assignments", index, "scheduleId"]`.

### Save changes against an editor revision

Capture each record's version when the editor opens. Pass it in the second argument, for example `tenant.resources.update({ id: resource.id, name: "Studio" }, { expectedVersion: resource.version })`. Resources and booking types accept this option on update and archive. Schedules accept it on update, delete, setOverrides and removeOverrides. A stale version raises `VERSION_CONFLICT`. When saving several changes together, use a transaction and pass each returned schedule version to the next override call. Capture the booking type version independently. Omitting the option preserves the loaded-version guard.

## Resource blocks

After authorizing the staff member in your app, use `tenant.staff().blocks` to reserve an entire resource. The interval is half-open and may exceed 366 days. Supply `endsAt: null` for an indefinite closure. For a full local day, convert consecutive local midnights to instants in the resource's time zone.

```ts
const closures = tenant.staff().blocks;
const lunch = await closures.create({
  resourceId: resource.id,
  startsAt: visitDate + "T12:00:00Z",
  endsAt: visitDate + "T13:00:00Z",
  reason: "Lunch",
  idempotencyKey: "lunch/" + visitDate,
});
const timeOff = await tenant.blocks.list({
  resourceId: resource.id,
  range: { from: nextMonday, to: followingDay },
});
await closures.reschedule({
  id: lunch.id,
  startsAt: visitDate + "T12:30:00Z",
  endsAt: visitDate + "T13:30:00Z",
});
await closures.cancel({ id: lunch.id });
```

Every placement respects blocks, including manual visits. Booking refuses a closure with `SLOT_UNAVAILABLE` if it overlaps another active closure, a buffered booking, a pending approval or a live hold. A block consumes no booking quota, invokes no booking callbacks and never appears in booking lists or history.

To display several staff calendars, pass `resourceIds` with 1–100 IDs instead of `resourceId`. Authorize every requested resource. Reordering or repeating IDs keeps the same cursor scope. A reschedule replaces both bounds together on the same resource, preserving the block ID and reason. A conflict leaves the old interval intact. A cancelled block or archived resource cannot be rescheduled.

Lists return active intervals overlapping the supplied range, ordered by start then ID. Authorize both reads in your app. The ordinary list omits the optional private reason (1 to 4,000 UTF-16 code units). Staff reads and writes return the reason or `null`.

Cancelling releases the whole interval and retains the record. Repeating a cancellation returns its original timestamp. Archived resources retain their blocks for listing and cancellation. New blocks on archived resources fail with `NOT_FOUND`. Retrying a keyed creation within the replay window returns the current block, even if it was cancelled.

## Schedules

Omitting `resourceId` creates a shared schedule. `isDefault: true` requires a resource and atomically sets its default. An assignment can use a shared schedule or its own resource's personal schedule.

<!-- snippet:preamble -->

```ts
const schedule = await tenant.schedules.create({
  resourceId: resource.id,
  name: "Monday hours",
  timeZone: "UTC",
  isDefault: true,
  rules: [{ weekday: 1, start: "09:00", end: "17:00" }],
});
await tenant.schedules.update({ id: schedule.id, name: "Clinic hours" });
await tenant.schedules.setOverrides({
  id: schedule.id,
  overrides: [{ date: closedDate.toISOString().slice(0, 10), intervals: [] }],
});
await tenant.schedules.get({ id: schedule.id });
await tenant.schedules.list({ resourceId: resource.id });
const shared = await tenant.schedules.create({ name: "Unused", timeZone: "UTC", rules: [] });
await tenant.schedules.delete({ id: shared.id });
```

Rules use ISO weekdays (1 is Monday, 7 is Sunday) and wall-clock ranges in `HH:MM`; `24:00` is allowed only as an end time. Schedule changes advance `updatedAt` by at least one millisecond.

`setOverrides` replaces only the submitted dates; other dates remain intact. Empty intervals close a date, and an empty overrides array changes no dates. Duplicate dates fail with `duplicate_override_date`.

`removeOverrides` removes the selected local dates so their weekly rules apply again, for example `tenant.schedules.removeOverrides({ id: schedule.id, dates: ["2026-12-25"] })`. Other overrides and schedule configuration are retained. Repeated dates and dates without overrides are harmless; at most 100,000 dates may be supplied. Like other schedule writes, every successful call increments the version, including an empty selection. Concurrent edits fail with `VERSION_CONFLICT`; pass transaction options or use `client.transaction` to compose removal with other writes.

`delete` returns the schedule as it was read and fails with `VERSION_CONFLICT` if another edit wins. It fails with `schedule_in_use` while any default or assignment references it.

## Booking types

Each booking type requires between 1 and 32 distinct resources. A booking reserves all assigned resources together. Each assignment’s optional `scheduleId` takes precedence over that resource’s default. An active type needs an effective schedule for every assignment when it is created or updated. An archived type may release its schedule even if its existing resource is archived. `slug: null` clears an existing slug on update.

<!-- snippet:preamble -->

```ts
const bookingType = await tenant.bookingTypes.create({
  name: "Consultation",
  durationMinutes: 30,
  bufferAfterMinutes: 10,
  assignments: [{ resourceId: resource.id }],
});
await tenant.bookingTypes.update({ id: bookingType.id, slug: "consultation" });
await tenant.bookingTypes.get({ id: bookingType.id });
await tenant.bookingTypes.list({ limit: 10 });
```

Three optional fields change how a type accepts bookings. Each needs an adapter that declares the matching capability; the built-in adapters declare all of them.

| Field                  | Default        | Effect                                                                                                                                                   | Guide                                                                            |
| ---------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `assignmentStrategy`   | `"collective"` | `"round-robin"` reserves one eligible resource instead of all of them                                                                                    | [Rotate bookings](../../README.md#rotate-bookings-across-available-hosts)        |
| `requiresConfirmation` | `false`        | `true` creates bookings as `pending` until they are approved or rejected                                                                                 | [Require approval](../../README.md#require-approval)                             |
| `bookingLimits`        | None           | `{ perDay?, perWeek?, timeZone? }` caps bookings per calendar day and per week starting Monday. Set at least one count, each an integer from 1 to 32,767 | [Limit bookings per day or week](../../README.md#limit-bookings-per-day-or-week) |

`bookingLimits.timeZone` is an IANA zone that sets the day and week boundaries. Limits count in UTC when it is omitted. On update, `bookingLimits: null` clears the limits and omission preserves them.

## Availability

Supply exactly one range form. Instant ranges are half-open `[from, to)` and filter slot starts. Viewer dates are inclusive in the explicit IANA zone; actual local day boundaries account for DST and skipped dates. Slots retain the source schedule's grid and are ordered by UTC instant. An explicit input duration must match the effective duration. Checking does not reserve a slot; another request can win before creation.

<!-- snippet:preamble -->

```ts
const { slots } = await tenant.availability.list({
  bookingTypeId: bookingType.id,
  dates: { from: visitDate, to: visitDate, timeZone: "UTC" },
});
const first = slots[0];
if (!first) throw new Error("Expected an available slot");
const checked = await tenant.availability.check({
  bookingTypeId: bookingType.id,
  startsAt: first.startsAt,
});
const instantSlots = await tenant.availability.list({
  bookingTypeId: bookingType.id,
  range: { from: nextMonday.toISOString(), to: followingDay.toISOString() },
});
```

Expected unavailability returns `{ available: false, reason: code }`; acceptance returns `{ available: true, reason: null }`. Malformed input, missing entities and infrastructure failures throw. For list queries, candidate attempts, schedule expansion and busy ranges each have a separate budget of 200,000 units, divided evenly among the required resources (rounded down), with at most 100,000 units per resource. Exhaustion raises `VALIDATION_FAILED`, for example with reason `candidates_too_large`, `expansion_too_large` or `busy_ranges_too_large`. A shorter range can reduce the work. Each slot’s `resourceIds` use UTF-8 byte order, matching the booking’s allocations.

For single-start checks and writes, each resource has a limit of 100,000
conflicting allocations. A move may read one extra row to exclude itself. An
unpinned round-robin search skips archived hosts. A pinned host, an existing
allocation or a collective assignment must still be active.

Viewer dates are inclusive. Around a rollback across midnight, the slot's actual
local start date determines which search returns it. Repeated labels may refer to
different UTC instants. Display the offset and submit the selected instant. On a
skipped calendar day, an explicit override on the receiving date controls bookable
hours, including a full closure. Raw `expandSchedule` from `@makerkit/booking-core` still projects nominal hours.

### Compare unsaved settings and host calendars

Use `tenant.staff().availability.list` on the server. Load authorized host free/busy intervals for the entire buffered window, including any time outside the visible date range. An empty array means the host is free. An omitted candidate in an explicit map raises a validation error. Fail the request if the provider cannot confirm availability.

```ts
const draftSlots = await tenant.staff().availability.list(
  {
    bookingTypeId: bookingType.id,
    dates: { from: visitDate, to: visitDate, timeZone: "UTC" },
    includeRemainingSeats: true,
  },
  {
    externalBusy: {
      [resource.id]: [{ startsAt: visitDate + "T11:00:00Z", endsAt: visitDate + "T11:30:00Z" }],
    },
    policy: {
      schedule: { timeZone: "UTC", rules: [{ weekday: 1, start: "09:00", end: "16:00" }] },
    },
    draft: {
      durationMinutes: 45,
      slotIntervalMinutes: 15,
      bufferAfterMinutes: 10,
      bookingLimits: null,
    },
  },
);
```

Use the actual type and assigned resource IDs. The list-only `draft` also accepts `bufferBeforeMinutes`, `minNoticeMinutes`, `bookingWindow` and `requiresConfirmation`. Omitted fields inherit saved rules. Set `bookingLimits: null` to clear caps in the preview. Specify duration in one place. Preview keeps existing allocations, holds and closures and changes no versions.

The example previews 45-minute appointments with a 10-minute buffer after each one. A start at 10:15 would occupy the host until 11:10 and conflict with the 11:00 meeting. A start at 11:30 can use the host as soon as that meeting ends.

Supply a fresh `externalBusy` snapshot to staff list, listForReschedule, check, create, hold, reschedule and createRecurring calls. Include each assigned resource and every occurrence. Use an empty array for a known free resource. Omitting the option skips the external check. Passing an explicit `undefined` or leaving a candidate out of a supplied snapshot fails validation. Intervals are half-open and block all seats. Snapshots stay outside storage, hooks and request identity. The provider can change after the read. The application owns synchronization, authorization and handling provider failures. Keep private guest overlays separate.

### Find a time to move an existing booking

`availability.listForReschedule` takes a `bookingId` and one range form, and returns `{ bookingVersion, slots }`. The booking must be confirmed. A started booking requires `allowStarted: true`. Pass `bookingVersion` to `bookings.reschedule` as `expectedVersion`, as the example under [Bookings and history](#bookings-and-history) does.

Authorize the caller for the booking before previewing its destinations. By default a preview keeps the booked duration, resource IDs and seats, applies current scheduling rules, and excludes the booking's own occupancy and quota usage. It runs no mutation callbacks. A move still checks its policy, version and available capacity when submitted.

## Server scheduling options

After authorizing the staff member in your application, call `const staff = client.staff()`. This exposes `staff.blocks`, `staff.availability` and `staff.bookings` for the current tenant. Inside a transaction, use `tx.staff()` on the callback client. Ordinary clients ignore these scheduling fields, including extra fields on existing options objects.

Construct options on the server and pass them as the second argument alongside `transaction` or `expectedVersion` where supported. Never forward a request body as options. The staff view itself does no authorization.

| Option                | Operations                                                                              | Effect                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `externalBusy`        | `list`, `listForReschedule`, `check`, `create`, `hold`, `reschedule`, `createRecurring` | Exclude supplied host conflicts for this evaluation.                                                    |
| `draft`               | `availability.list`                                                                     | Preview unsaved booking rules against current occupancy without writing.                                |
| `allowStarted: true`  | `listForReschedule`, `reschedule`, `cancel`                                             | Skip only the original start cutoff. Status and version checks still apply.                             |
| `policy`              | `list` and `check` on availability, `listForReschedule`, `create`, `reschedule`         | Replace hours, duration or spacing for this call. Use the same policy on preview and write.             |
| `placement: "manual"` | `availability.check`, `bookings.create`, `bookings.reschedule`                          | Skip notice, booking window, grid and hours for a specific start. Lists always use scheduled placement. |
| `allowEnded: true`    | Manual `check`, `create`, `reschedule`                                                  | Allow the visit to have ended. Rescheduling also requires `allowStarted: true`.                         |

For example, the clinic opens on Monday evening for longer consultations. Use the same server-owned options to find a time, check the selection and book it. Only the write reserves the slot.

```ts
const staff = tenant.staff();
const evening = {
  policy: {
    durationMinutes: 45,
    gapMinutes: 10,
    schedule: {
      timeZone: "UTC",
      rules: [],
      overrides: [{ date: visitDate, intervals: [{ start: "18:00", end: "20:00" }] }],
    },
  },
};
const { slots: eveningSlots } = await staff.availability.list(
  { bookingTypeId: bookingType.id, dates: { from: visitDate, to: visitDate, timeZone: "UTC" } },
  evening,
);
const selected = eveningSlots[0];
if (!selected) throw new Error("No evening slots available");
const consultation = { bookingTypeId: bookingType.id, startsAt: selected.startsAt };
const check = await staff.availability.check(consultation, evening);
if (!check.available) throw new Error("Refresh the evening slots");
const eveningVisit = await staff.bookings.create(
  { ...consultation, idempotencyKey: "evening-visit-17" },
  evening,
);
```

On retry, call the write directly with the original start and idempotency key. The requested duration, manual placement, `allowStarted: true` and `allowEnded: true` affect request identity. Hours and spacing can change between retries without creating another visit.

Supply one `policy.schedule` for all assigned resources or a `policy.schedules` map keyed by resource ID. Each value has `timeZone`, `rules` and optional `overrides`. Omitting overrides clears exceptions for this call. The map must cover every candidate, including every active host in an unpinned round-robin pool. A pinned search or move needs only the selected resources. Stored schedules must still exist. Booking rechecks their versions on write. The host is responsible for freshness of externally supplied hours.

`policy.durationMinutes` sets the length in whole minutes from 1 to 527,040. The slot interval stays unchanged. A move within the same booking type defaults to the booked length. A transfer must preserve it. The first argument's `durationMinutes` only asserts that the length matches.

`policy.gapMinutes` accepts whole minutes from 0 through 2,147,483,647. Booking applies the break once between adjacent bookings. If the first visit ends at 10:00, has a five-minute after-buffer and the next visit has a three-minute before-buffer, a ten-minute gap allows a start at 10:18 if the grid and hours allow it. A closure ending at 10:00 permits 10:03. Only normal buffers apply next to a closure. A gap never changes the stored allocations, so supply it on each preview and write. Use stored buffers for lasting protection.

Even a zero gap is refused for manual placement and if any participating resource has more than one seat. Pin a single-seat host to restrict a round-robin search. Manual placement may include a duration, but supplying replacement hours with it fails validation. By default, manual placement accepts in-progress visits until their exclusive end. Pending approvals still need a future start. Resource eligibility, buffers, capacity and booking limits always apply. Holds, recurring creation and moves of series members reject policy and placement options. This includes retries of a series move with the original idempotency key, even when the only change is replacement hours or explicit `placement: "scheduled"`.

With PostgreSQL or Drizzle, upgrade the adapter together with Booking. When the end cutoff applies, manual writes with an injected adapter clock require a transactional executor to check the end after waiting for locks. See [adapter clocks](../postgres/README.md#the-adapter-clock).

When using the core guards directly, `assertCanRescheduleBooking(input)` always checks the start. Use `assertCanRescheduleBookingForStaff(input, { allowStarted: true })` for an authorized correction. Similarly, `validateBookingRequest` always applies the public rules. Use `validateBookingRequestForStaff` for manual placement.

Before hooks receive isolated copies of the supplied `policy`, `placement`, `allowStarted` and `allowEnded` on their context. Booking saves the resulting interval and allocations. The options do not become stored configuration. See [the walk-in example](../../README.md#book-a-walk-in-and-correct-its-time).

### Record a visit after it ends

A receptionist enters yesterday’s walk-in, then corrects its start by 15 minutes. Use the actual arrival time and a stable key for each operation. Only grant these permissions after authorizing the staff member.

```ts
const reception = tenant.staff();
const yesterday = addUtcDays(exampleNow, -1);
const arrival = { bookingTypeId: bookingType.id, startsAt: yesterday.toISOString() };
const historical = { placement: "manual", allowEnded: true } as const;
// Preview only on the first attempt. Retry the write directly if its response is lost.
const { available } = await reception.availability.check(arrival, historical);
if (!available) throw new Error("Check the recorded time");
const recorded = await reception.bookings.create(
  { ...arrival, idempotencyKey: "walk-in-18" },
  historical,
);

const actualStart = new Date(yesterday.getTime() - 15 * 60_000).toISOString();
const corrected = await reception.bookings.reschedule(
  { id: recorded.id, startsAt: actualStart, idempotencyKey: "correct-18" },
  { ...historical, allowStarted: true, expectedVersion: recorded.version },
);
```

At or after the end, a manual check normally reports `MIN_NOTICE_VIOLATION` and a write throws it. The staff override removes only that end cutoff. A past booking counts toward each day and week its interval touches in the configured time zone. If a response is lost, retry the original write directly with its key. A fresh availability check can see the reservation you just made and refuse that time. Booking writes the normal events when you record the visit, so consider suppressing reminders for visits that already ended.

For a finished **round-robin** visit, pass the actual host’s `resourceId` in the first argument to both `staff.availability.check` and `staff.bookings.create`. Omitting it fails with `VALIDATION_FAILED` and `resource_mismatch`, even if only one host is free. A move keeps the booked host.

Booking uses the request time and effective duration to decide whether the visit has ended. Recording a finished visit leaves the next host’s turn unchanged. In-progress and future visits advance the rotation, even with `allowEnded: true`. Use a [transactional PostgreSQL executor](../postgres/README.md#the-adapter-clock) or Drizzle for this workflow.

A booking requiring approval must still start in the future. Lists, holds, recurring creation and cancellations reject `allowEnded` on the staff client. Use `allowStarted` alone to cancel a started visit.

## Capacity and seats

Set `capacity` when creating a resource. Availability list, check and booking
create accept `seats`. Both default to one and accept integers up to 32,767.
A collective booking reserves the requested seats on each required resource.
A round-robin booking reserves them on one eligible resource. Occupancy counts
active allocations over their full buffered intervals. Rescheduling preserves
the original seat count, and cancelling releases it.

Capacity is fixed for a resource's lifetime.

Pass `includeRemainingSeats: true` to either availability list method to receive `remainingSeats` on each slot. This is the largest party that fits before the proposed booking, based on peak occupancy during the buffered interval. Collective slots take the minimum across required resources. Round-robin slots take the maximum on one eligible host. Moves exclude the existing booking. Recheck at placement.

## Bookings and history

A booking is `held`, `pending`, `confirmed`, `cancelled`, `rejected` or `expired`. The first three reserve their resources. Every write returns the booking, except `createRecurring`, which returns `{ seriesId, bookings }`.

| Operation         | Input                                                                                                   | Starts from                                        | Result                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------- |
| `create`          | `bookingTypeId`, `startsAt`, optional `resourceId`, `seats`, `durationMinutes`, `attendees`, `metadata` | No booking                                         | `confirmed`, or `pending` when the type requires approval |
| `hold`            | The `create` fields and `ttlMinutes` (1 to 1,440)                                                       | No booking                                         | `held`, with `holdExpiresAt`                              |
| `confirm`         | `id`                                                                                                    | `held`, before its deadline                        | `confirmed`                                               |
| `approve`         | `id`                                                                                                    | `pending`, before the start                        | `confirmed`                                               |
| `reject`          | `id`, optional `reason`                                                                                 | `pending`, at any time                             | `rejected`                                                |
| `reschedule`      | `id`, `startsAt`, optional `destinationBookingTypeId`                                                   | `confirmed`, before the start                      | `confirmed` at the new time                               |
| `cancel`          | `id`, optional `reason`                                                                                 | `held`, `pending` or `confirmed`, before the start | `cancelled`                                               |
| `createRecurring` | The `create` fields and `recurrence: { frequency, count, timeZone }`                                    | No booking                                         | 2 to 52 bookings that share a `seriesId`                  |

Every write also accepts an optional `idempotencyKey`. `confirm`, `approve`, `reject`, `reschedule` and `cancel` take `{ expectedVersion }` as a second argument and fail with `VERSION_CONFLICT` when the booking has moved on. A write from any other status fails with `INVALID_TRANSITION`.

Storage rechecks inclusive minimum notice
and the original start after lock waits. Use the same clock in the service and
adapter for simulations. With an injected clock, a query-only PostgreSQL executor
can check ordinary writes only at dispatch. By default, at the original start, cancel and reschedule fail with `INVALID_TRANSITION/booking_started`. Reschedule preserves ID, attendees, metadata, creation time and booked duration, and validates the destination against current rules. Use `destinationBookingTypeId` on both `availability.listForReschedule` and `bookings.reschedule` to transfer a standalone confirmed booking to a different collective type without approval. The destination type governs the new allocations and rules. Editing a booking type's duration affects new bookings only: an existing booking keeps its booked duration when rescheduled, while the current hours, slot grid, buffers, notice and window still apply.

<!-- snippet:preamble -->

```ts
const request = {
  bookingTypeId: bookingType.id,
  startsAt: first.startsAt,
  attendees: [{ name: "Ann", email: "ann@example.com", timeZone: "UTC" }],
  metadata: { visit: "initial" },
  idempotencyKey: "visit-123",
};
const created = await tenant.bookings.create(request);
const preview = await tenant.availability.listForReschedule({
  bookingId: created.id,
  dates: { from: visitDate, to: visitDate, timeZone: "Europe/London" },
});
const destination = preview.slots.find((slot) => slot.startsAt !== created.startsAt);
if (!destination) throw new Error("No alternative slots");
const moved = await tenant.bookings.reschedule(
  { id: created.id, startsAt: destination.startsAt, idempotencyKey: "move-123" },
  { expectedVersion: preview.bookingVersion },
);
const cancelled = await tenant.bookings.cancel(
  { id: moved.id, reason: "Client request", idempotencyKey: "cancel-123" },
  { expectedVersion: moved.version },
);
const replayed = await tenant.bookings.create(request);
await tenant.bookings.get({ id: created.id });
const page = await tenant.bookings.list({ bookingTypeId: bookingType.id, limit: 10 });
const history = await tenant.bookings.history({ id: created.id });
```

`replayed` has the same ID and current cancelled state.

Successful mutations append one event each; failures and replays append none. `bookings.history` returns the events ordered by per-booking `sequence` (the booking version after each write). Event `at` and mutation `updatedAt` are clamped to at least the stored `updatedAt` plus 1 ms, so timestamps remain monotonic under clock skew.

Fresh booking mutations and their after hooks describe the version written by that operation, including when another client changes the booking before the response arrives. An active matching idempotency key returns the current booking and skips the hook. New creation events include the initial `payload.status` (`held`, `pending`, or `confirmed`). Older events can omit it. A consumer cannot infer a hold or an immediate confirmation from an absent status.

### Lists and pagination

`bookings.list` filters by `resourceId`, `bookingTypeId`, `status` and an instant `range`, which selects bookings whose booked interval overlaps it. Booking lists order by `(startsAt, id)`. Configuration lists order by ID; schedule filters `resourceId` and `shared` intersect.

For a lane view, pass `resourceIds` instead of `resourceId` to `bookings.list`. Supply 1 to 100 IDs. The built-in adapters filter before pagination and return each booking once with all allocations. Reordering or repeating IDs preserves the cursor. Authorize the entire projection before returning it. Custom adapters must implement the filter and advertise `multiResourceList: true`.

All list pages return `{ items, nextCursor }`. `nextCursor` is `null` on the last page. Otherwise pass it back as `cursor` with the same filters; a cursor used with different filters fails with `invalid_cursor`. Page limits default to 50 and must be integers in 1..100.

### Holds

Use `bookings.hold` with a TTL and `bookings.confirm` before the storage deadline, or `bookings.cancel` to release the hold early. A hold stops reserving capacity and counting toward booking limits at its deadline. From then on `confirm` fails with `INVALID_TRANSITION/hold_expired`, while the booking still reads `held`.

Schedule `maintenance.expireHolds` for each tenant to record the expiry of overdue holds. Each call moves up to `limit` overdue holds to `expired` and returns `{ expired }`. See [temporary reservations](../../README.md#reserve-a-slot-temporarily) for the call sequence.

<!-- snippet:preamble -->

```ts
const abandoned = await tenant.bookings.hold({
  bookingTypeId: bookingType.id,
  startsAt: first.startsAt,
  ttlMinutes: 15,
});
// The customer left checkout: free the slot now instead of at the deadline.
await tenant.bookings.cancel({ id: abandoned.id, reason: "Checkout abandoned" });

const hold = await tenant.bookings.hold({
  bookingTypeId: bookingType.id,
  startsAt: first.startsAt,
  ttlMinutes: 15,
  idempotencyKey: "hold-124",
});
const paid = await tenant.bookings.confirm({ id: hold.id, idempotencyKey: "confirm-124" });

// Run on a schedule: records the expiry of holds whose deadline has passed.
const { expired } = await tenant.maintenance.expireHolds({ limit: 50 });
```

`abandoned` ends `cancelled`, `paid` is the `hold` booking with status `confirmed`, and `expired` is 0 because no hold is overdue.

### Configuration changes during a booking write

The built-in adapters recheck the booking type, admitted resources and schedules when creating or moving a booking. If any observed version changes before the write, the command rolls back and the service evaluates the same request against the current configuration. A rename or an edit to another date does not cost the caller the booking; an edit that no longer admits it fails for the current rule, such as `OUTSIDE_AVAILABILITY`. `before` hooks run once, and every evaluation uses the request's clock instant and idempotency key. If the configuration changes during three evaluations in a row, the call fails with a retryable `VERSION_CONFLICT` whose `details.reason` is `configuration_changed`. A successful configuration edit returns the version written by that call, even if another editor commits before its result is read.

### Recurring series

Use `bookings.createRecurring` for daily or weekly series with a local recurrence time zone. `recurrence` is `{ frequency: "daily" | "weekly", count, timeZone }` with `count` from 2 to 52. `startsAt` is the first occurrence, and later ones keep its local clock time in `timeZone`. The result is `{ seriesId, bookings }` in occurrence order, and every member carries the `seriesId`.

The series owns its transaction: inside `client.transaction` or with a `{ transaction }` handle it fails with `recurring_transaction_unsupported`. Each occurrence checks availability and booking limits inside the series transaction. A start skipped by a clock change fails the series with `nonexistent_local_time`, and `details.seriesIndex`, `details.value` and `details.timeZone` name the occurrence. A concurrent configuration change detected before commit rolls back the series, and the service evaluates every occurrence again against the current configuration in a new transaction. See [recurring series](../../README.md#book-a-recurring-series).

### Manual approval

A booking type with `requiresConfirmation: true` accepts pending requests only
before the start. Listing and checking these slots require approval support too.
A confirmed move keeps its confirmed status.
Pending approvals consume their allocations and quota until decided. Approve
before start, reject at any time, or cancel before start. See
[approval lifecycle](../../README.md#require-approval).

<!-- snippet:preamble -->

```ts
const reviewedType = await tenant.bookingTypes.create({
  name: "Specialist consult",
  durationMinutes: 30,
  requiresConfirmation: true,
  assignments: [{ resourceId: resource.id }],
});
const lastSlot = slots.at(-1);
if (!lastSlot) throw new Error("Expected an available slot");

const declinedRequest = await tenant.bookings.create({
  bookingTypeId: reviewedType.id,
  startsAt: lastSlot.startsAt,
});
const declined = await tenant.bookings.reject({
  id: declinedRequest.id,
  reason: "Outside the referral area",
});

// The rejection released the slot, so a new request can take it.
const pendingRequest = await tenant.bookings.create({
  bookingTypeId: reviewedType.id,
  startsAt: lastSlot.startsAt,
});
const approved = await tenant.bookings.approve(
  { id: pendingRequest.id, idempotencyKey: "approve-125" },
  { expectedVersion: pendingRequest.version },
);
```

`declinedRequest` and `pendingRequest` start `pending`. `declined` is `rejected` and `approved` is `confirmed`.

### Idempotency

Keys are scoped by tenant and operation (`blocks.create`, `blocks.reschedule`, `blocks.cancel`, `bookings.create`, `bookings.hold`, `bookings.confirm`, `bookings.approve`, `bookings.reject`, `bookings.cancel`, `bookings.reschedule`, `bookings.createRecurring`). Successful claims last 24 hours from the service operation clock; failures leave no claim. Active-claim lookup uses adapter wall time. If a keyed operation’s expiry is already in the past because its service clock lags, it fails with `VALIDATION_FAILED` / `idempotency_clock_skew`. Give the adapter the service's clock (`memoryAdapter({ clock })`, `postgresAdapter(executor, { clock })`), or keep the service clock aligned with adapter time. Expired claims stop replaying even before purge; reuse then represents a new attempt.

Hash version 1 is lowercase SHA-256 of UTF-8 canonical JSON. Object keys sort recursively in UTF-16 order; array order is preserved. Instants normalize to UTC milliseconds. Omitted attendees and metadata become `[]` and `{}` (including attendee metadata). Other absent optional fields are omitted. Explicit resource, duration, attendee optional fields, cancellation reason and caller `expectedVersion` remain distinguishable from omission. Raw validated metadata is hashed before schema transformation. Create hashes booking type, start, attendees, metadata and supplied resource/duration; cancel hashes ID and supplied reason; reschedule hashes ID and normalized destination start. An explicit policy duration, manual placement and each enabled permission (`allowStarted`, `allowEnded`) also count toward request identity. Replacement hours, gaps and host busy intervals are configuration, so a successful request replays when they change. Keys, tenant (already scoped), generated IDs/events, clock, resolved configuration and transaction handles are excluded.

For a block, the creation key covers the resource, normalized start, end (including an explicit `null`) and reason. An omitted reason becomes `null`. The reschedule key covers the block ID and both normalized bounds, including a `null` end. The cancellation key covers the block ID. A matching key returns the current block, even if staff have since moved or cancelled it.

For a booking, a matching active claim returns the original booking in its **current state**, before mutable eligibility/version checks, without appending an event. Recurring replay returns the current members in occurrence order. A changed request with the same key raises `IDEMPOTENCY_KEY_REUSED`.

### Recover a lost response

Call `tenant.bookings.reconcile({ operation: "create", idempotencyKey: key })` outside any transaction. Use the exact booking method name as the operation. A live claim returns `{ status: "committed", bookingId }`. For `createRecurring`, `bookingId` is the first booking ID and the result includes `seriesBookingIds` in occurrence order. Authorize each ID and load its current state. The lookup performs no writes, invokes no hooks and compares no payload. Bind each key to one authenticated actor and intent in the application.

`{ status: "unknown" }` covers requests still in flight, failed operations and claims past the 24-hour lifetime. Absence alone cannot establish that another attempt is safe.

### Snapshot buffers

Each allocation stores its booked and blocked intervals. Existing blocked bounds remain authoritative when booking-type buffers change; availability never recomputes historical buffers. A successful reschedule snapshots the current buffers at its destination. All intervals are half-open, so touching bounds do not conflict.

## Transactions

`transaction(fn)` returns the callback result, commits on success and rolls back on throw. The adapter may re-run the callback on a retry: perform external effects after the transaction completes. The callback client binds every read and write to its handle. Nested composition joins the existing scope. Callback exceptions propagate unchanged.

<!-- snippet:preamble -->

```ts
const composed = await tenant.transaction(async (client) => {
  const room = await client.resources.create({ kind: "room", name: "Second room" });
  return client.resources.get({ id: room.id });
});
if (!adapter.transaction) throw new Error("Adapter must support composition");
const joined = await adapter.transaction(async (transaction) => {
  const room = await tenant.resources.create({ kind: "room", name: "Third room" }, { transaction });
  return tenant.transaction(async (client) => client.resources.get({ id: room.id }), {
    transaction,
  });
});
```

The second form demonstrates joining an adapter-owned handle with `{ transaction }`; a production joining adapter can similarly join a supported host database transaction. A different explicit handle inside a bound client fails with `transaction_mismatch`; closed or foreign memory handles fail with `invalid_transaction`. Non-joining adapters expose `Tx = never` and reject runtime transaction input with `transaction_unsupported`. Adapters without composition support reject `transaction(fn)` with the same reason. Joined commands use savepoints: a caught command conflict preserves earlier transaction writes. Mutations with a matching after hook require a service-owned transaction to observe commit. The library does not retry caller-owned transactions; exhausted database concurrency errors surface as retryable `CONCURRENCY_RETRY_EXHAUSTED`.

Concurrent joined calls are serialized per handle and leave identical final state and invariants on every adapter. Which call loses and its error code depend on timing; await all calls before the transaction callback settles.

## Maintenance and archiving

Maintenance is tenant-scoped and applications schedule it themselves.

| Operation                                         | Input                                                | Returns            |
| ------------------------------------------------- | ---------------------------------------------------- | ------------------ |
| `maintenance.expireHolds(input?)`                 | `{ limit? }`: 1 to 100 holds per call, 50 if omitted | `{ expired }`      |
| `maintenance.purgeExpiredIdempotencyKeys(input?)` | `{ before? }`: an instant cutoff                     | `{ deletedCount }` |

Purge includes claims expiring at or before the cutoff,
capped at both the service and storage clocks. Omit the cutoff to purge expired claims. See [Holds](#holds) for `expireHolds`.

Archiving preserves existing bookings and history while preventing new eligibility through the archived configuration.

<!-- snippet:preamble -->

```ts
const purged = await tenant.maintenance.purgeExpiredIdempotencyKeys({
  before: purgeBefore.toISOString(),
});
await tenant.bookingTypes.archive({ id: bookingType.id });
await tenant.resources.archive({ id: resource.id });
```

## Errors

Use the branded `isBookingError` helper from `@makerkit/booking` (it works across loaded copies). `isBookingError(error, "VALIDATION_FAILED")` narrows `error.details.reason` to the `ValidationFailedReason` union. `BookingError` extends `StackError` from `@makerkit/stack-kit`. Handle unknown future codes with a default branch. Caller validation errors include bounded JSON-safe `details.reason`, `details.value`, and a field `details.path` where identifiable. Do not rely on message wording.

```ts
let failureCode: string | undefined;
try {
  await tenant.resources.get({ id: "missing" });
} catch (error) {
  if (isBookingError(error, "VALIDATION_FAILED") && error.details.reason === "schedule_required") {
    throw error;
  }
  if (!isBookingError(error)) throw error;
  failureCode = error.code;
  // A transport-safe payload excludes stack and cause.
  const payload = error.toJSON();
  console.log(payload.code, payload.details);
}
```

| Code                          | Meaning                                                                                                                                     | `details.reason` values                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VALIDATION_FAILED`           | Invalid input, configuration or adapter support                                                                                             | See the next table                                                                                                                                              |
| `NOT_FOUND`                   | Entity absent in this tenant                                                                                                                |                                                                                                                                                                 |
| `SLOT_UNAVAILABLE`            | The slot is taken or the booking type's limit is reached; database exclusion remains authoritative                                          | `blocked_range_overlap`, `booking_limit_reached`                                                                                                                |
| `OUTSIDE_AVAILABILITY`        | Outside schedule hours or off the slot grid                                                                                                 | `outside_availability`, `off_grid`                                                                                                                              |
| `MIN_NOTICE_VIOLATION`        | Minimum notice is not met                                                                                                                   | `min_notice`                                                                                                                                                    |
| `OUTSIDE_BOOKING_WINDOW`      | Start is beyond the booking window                                                                                                          | `outside_booking_window`                                                                                                                                        |
| `INVALID_TRANSITION`          | Lifecycle guard                                                                                                                             | `booking_started`, `invalid_status_transition`, `invalid_reschedule_status`, `hold_expired`, `hold_invalid_state`, `approval_expired`, `approval_invalid_state` |
| `VERSION_CONFLICT`            | Stale optimistic version. `configuration_changed` is retryable: scheduling configuration changed during every evaluation of a booking write | `configuration_changed`, `approval_policy_changed`                                                                                                              |
| `IDEMPOTENCY_KEY_REUSED`      | Active key has a different request hash                                                                                                     |                                                                                                                                                                 |
| `CONCURRENCY_RETRY_EXHAUSTED` | Database concurrency retries exhausted; inspect `retryable`                                                                                 |                                                                                                                                                                 |
| `SCHEMA_OUTDATED`             | Adapter requires a newer schema                                                                                                             |                                                                                                                                                                 |
| `ADAPTER_ERROR`               | Persistence failure; memory lock waits are retryable                                                                                        | `lock_timeout`                                                                                                                                                  |

`VALIDATION_FAILED` always carries a reason. The `ValidationFailedReason` type lists every one, including the time and date parsing reasons; these are the ones a service caller meets most often.

| Area                 | `details.reason` values                                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Input                | `invalid_input`, `invalid_field`, `out_of_range`, `invalid_limit`, `invalid_cursor`, `duplicate_override_date`, `nonexistent_local_time`                                                                                                                                       |
| Entities             | `slug_taken`, `entity_exists`, `entity_archived`, `invalid_assignment_count`, `resource_required`, `resource_mismatch`, `schedule_resource_mismatch`, `schedule_required`, `schedule_in_use`, `duration_mismatch`, `immutable_capacity`                                        |
| Work budgets         | `range_too_large`, `candidates_too_large`, `expansion_too_large`, `busy_ranges_too_large`                                                                                                                                                                                      |
| Metadata             | `metadata_too_deep` (more than 64 nesting levels), `invalid_metadata`, `metadata_invalid` (schema issues), `metadata_validation_failed` (validator exception)                                                                                                                  |
| Configuration        | `invalid_clock`, `invalid_generated_id`, `invalid_max_range_days`, `idempotency_clock_skew`                                                                                                                                                                                    |
| Transactions         | `transaction_unsupported`, `transaction_mismatch`, `invalid_transaction`, `after_hook_transaction_unsupported`, `recurring_transaction_unsupported`                                                                                                                            |
| Adapter capabilities | `unsupported_holds`, `unsupported_approvals`, `unsupported_booking_limits`, `unsupported_capacity`, `unsupported_assignment_strategy`, `unsupported_booking_transfer`, `unsupported_recurring_bookings`, `approval_hold_unsupported` (a hold on a type that requires approval) |

When a `before` hook throws `BookingError("VALIDATION_FAILED", message)` without details, the reason defaults to `invalid_field`.

## Defaults and IDs

| Setting                          | Default / limit                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Tenant                           | None: call `forTenant`; IDs and slugs are nonempty, at most 255 UTF-8 bytes                                               |
| Availability range               | 62 elapsed days for instant ranges, or 62 local dates inclusive for date queries; configurable with `limits.maxRangeDays` |
| Booking window                   | `{ kind: "rolling", days: 365 }` when omitted; at most 3,660 days                                                         |
| Duration                         | Positive integer minutes, at most 527,040 (366 days)                                                                      |
| Slot interval                    | Booking duration                                                                                                          |
| Buffers and minimum notice       | 0 minutes; non-negative integers                                                                                          |
| Metadata / attendees / overrides | `{}` / `[]` / `[]`                                                                                                        |
| Nullable fields                  | `null`; attendee role defaults to `"attendee"`                                                                            |
| Clock                            | The system clock; one validated `clock.now()` sample per operation                                                        |
| Page size                        | 50; integers in 1..100                                                                                                    |
| Seats and resource capacity      | 1; integers up to 32,767                                                                                                  |
| Assignments per booking type     | 1 to 32 distinct resources                                                                                                |
| Hold TTL                         | Required, 1 to 1,440 minutes; the deadline is never later than the start                                                  |
| Recurring series                 | 2 to 52 occurrences                                                                                                       |
| Idempotency claims               | 24 hours                                                                                                                  |
| IDs                              | `${prefix}_${uuidv7}`, using operation time and Web Crypto randomness                                                     |

Prefixes are `res` (resource), `sch` (schedule), `btyp` (booking type), `bk` (booking), and `evt` (event). Caller resource and booking-type IDs bypass generation. Child storage IDs are adapter-owned. IDs have no within-millisecond monotonicity guarantee. Public instant outputs use UTC `Z` strings with milliseconds; no Date or Temporal objects appear in outputs.

## Memory adapter

`memoryAdapter({ lockTimeoutMs?, clock? })` is **test-only**, non-durable in-process storage, with no cross-process locking or production durability guarantee. It declares every capability. Each instance is isolated; returned aggregates are detached copies. A per-instance mutex serializes writes and compositions. `lockTimeoutMs` defaults to 5,000 and must be an integer in 1..2,147,483,647. Exceeding the lock wait raises retryable `ADAPTER_ERROR` with reason `lock_timeout`; it does not cancel an active callback. Inside raw `adapter.transaction`, pass its handle to every read/write. An awaited unjoined write or nested raw transaction waits on its own lock and times out. Prefer the bound service callback client.

## Adapter contract

`@makerkit/booking/adapter` exports the types a persistence adapter implements. A `BookingAdapter<Tx>` has an `id`, `contractVersion: 1`, tenant-scoped `read` functions, `execute(command)` for the ten command types in `BOOKING_COMMAND_TYPES`, `checkSchema()` and an optional `transaction(fn)`. Its `capabilities` declare the optional features it supports. A service call that needs an undeclared capability fails with `VALIDATION_FAILED` and the reason shown.

| Capability              | Enables                                                        | Reason when missing               |
| ----------------------- | -------------------------------------------------------------- | --------------------------------- |
| `roundRobin`            | `assignmentStrategy: "round-robin"`                            | `unsupported_assignment_strategy` |
| `historicalRoundRobin`  | Keep the next turn when recording a finished visit             | `unsupported_assignment_strategy` |
| `bookingTransfers`      | `destinationBookingTypeId` on reschedule                       | `unsupported_booking_transfer`    |
| `capacity`              | Resource `capacity` and `seats` above one                      | `unsupported_capacity`            |
| `bookingLimits`         | `bookingLimits` on a booking type                              | `unsupported_booking_limits`      |
| `bookingLimitTimeZones` | `bookingLimits.timeZone`                                       | `unsupported_booking_limits`      |
| `recurringBookings`     | `bookings.createRecurring`                                     | `unsupported_recurring_bookings`  |
| `holds`                 | `bookings.hold`, `bookings.confirm`, `maintenance.expireHolds` | `unsupported_holds`               |
| `approvals`             | `requiresConfirmation: true`                                   | `unsupported_approvals`           |
| `joinTransaction`       | `{ transaction }` options and a non-`never` `Tx`               | `transaction_unsupported`         |

The `@makerkit/booking-testing` suite, [`runConformance(makeAdapter, options)`](../testing/README.md), holds every adapter to six requirements:

| Requirement | Guarantee                                                  |
| ----------- | ---------------------------------------------------------- |
| R1          | Atomic blocked-range exclusion                             |
| R2          | Exclusion is rechecked on transitions to a blocking status |
| R3          | Command atomicity and joined savepoint rollback            |
| R4          | Linearizable idempotency                                   |
| R5          | Tenant isolation                                           |
| R6          | Millisecond round trips                                    |

It runs against `memoryAdapter`, `postgresAdapter` over node-postgres and postgres.js, and `drizzleAdapter` over node-postgres, all with 20-way race suites (200 rounds in CI, on PostgreSQL 14, 16 and 18), plus PGlite and Drizzle over PGlite as a sequential profile with the race suites skipped by name. Model-based (P20), differential against the memory reference (P21), concurrent-batch (P22) and idempotency (P23) properties use fast-check; a faulty-adapter self-test proves the suite fails broken adapters. Memory tests are not PostgreSQL race evidence: the database targets are. Service-level integration and race coverage also lives in `packages/postgres/test/integration/services-invariants.test.ts`.

## Development

Every TypeScript example in this README is compiled and executed against memory by `test/docs-examples.test.ts`. The test pins the examples, so change both together. From the repository root, build once, then run the unit tests and the repository checks:

```sh
pnpm build
(cd libraries/booking/packages/booking && TZ=UTC pnpm exec vp test run --project unit --coverage)
pnpm check
```
