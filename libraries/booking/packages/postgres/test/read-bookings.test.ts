import { describe, expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createBookingReads } from "../src/internal/reads/bookings.ts";
import { createEventReads } from "../src/internal/reads/events.ts";
import { createIdempotencyReads } from "../src/internal/reads/idempotency.ts";
import {
  decodeBlockedRange,
  decodeBooking,
  decodeBookingEvent,
} from "../src/internal/rows/booking.ts";

const at = "2025-11-02T05:30:00.123Z";
const end = "2025-11-02T06:30:00.987Z";
const startMs = String(Date.parse(at));
const endMs = String(Date.parse(end));
const booking = {
  id: "A",
  tenant_id: "a",
  booking_type_id: "bt",
  status: "confirmed",
  version: 1,
  starts_at: startMs,
  ends_at: endMs,
  created_at: startMs,
  updated_at: endMs,
  cancelled_at: null,
  cancellation_reason: null,
  metadata: { tenant: "a" },
  allocations: [],
  attendees: [],
};
const allocation = {
  booking_id: "A",
  resource_id: "r",
  starts_at: startMs,
  ends_at: endMs,
  blocked_starts_at: startMs,
  blocked_ends_at: endMs,
};
const attendee = {
  booking_id: "A",
  name: "Guest",
  email: "guest@example.test",
  time_zone: null,
  external_id: null,
  role: "attendee",
  metadata: {},
};
const event = {
  sequence: 1,
  id: "e",
  tenant_id: "a",
  booking_id: "A",
  type: "created",
  occurred_at: startMs,
  payload: { v: 1 },
};
const claim = {
  scope: "create",
  key: "key",
  request_hash: "hash",
  hash_version: 1,
  booking_id: "A",
  expires_at: endMs,
};
function recording(batches: unknown[][]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      return { rows: (batches.shift() ?? []) as R[] };
    },
  };
  return { calls, executor };
}
const failed = {
  code: "ADAPTER_ERROR",
  details: expect.objectContaining({ reason: "row_decode_failed" }),
};

describe("booking row decoding (DEC019, DEC004, R6)", () => {
  it("hydrates exact timestamps, attendee roles and cancellation without child identities", () => {
    expect(decodeBooking(booking, [allocation], [attendee])).toEqual({
      id: "A",
      tenantId: "a",
      bookingTypeId: "bt",
      status: "confirmed",
      version: 1,
      startsAt: at,
      endsAt: end,
      createdAt: at,
      updatedAt: end,
      cancellation: null,
      metadata: { tenant: "a" },
      allocations: [
        { resourceId: "r", startsAt: at, endsAt: end, blockedStartsAt: at, blockedEndsAt: end },
      ],
      attendees: [
        {
          name: "Guest",
          email: "guest@example.test",
          timeZone: null,
          externalId: null,
          role: "attendee",
          metadata: {},
        },
      ],
    });
    expect(
      decodeBooking(
        { ...booking, cancelled_at: endMs, cancellation_reason: "Changed" },
        [],
        [{ ...attendee, time_zone: "Asia/Kathmandu", role: "host", external_id: "external" }],
      ),
    ).toMatchObject({
      cancellation: { at: end, reason: "Changed" },
      attendees: [{ timeZone: "Asia/Kathmandu", role: "host", externalId: "external" }],
    });
    expect(decodeBooking({ ...booking, cancelled_at: endMs }, [], []).cancellation).toEqual({
      at: end,
      reason: null,
    });
    expect(decodeBlockedRange(allocation)).toEqual({
      resourceId: "r",
      bookingId: "A",
      startMs: Number(startMs),
      endMs: Number(endMs),
    });
    expect(decodeBookingEvent(event)).toEqual({
      sequence: 1,
      id: "e",
      tenantId: "a",
      bookingId: "A",
      type: "created",
      at,
      payload: { v: 1 },
    });
  });
  it.each([
    { status: "unknown" },
    { version: 0 },
    { version: 1.5 },
    { version: "1" },
    { version: Infinity },
    { starts_at: `${startMs}.001` },
    { metadata: [] },
    { cancellation_reason: 4 },
    { cancelled_at: undefined },
    { booking_type_id: null },
  ])("rejects invalid booking fields %j", (patch) => {
    expect(() => decodeBooking({ ...booking, ...patch }, [], [])).toThrowError(
      expect.objectContaining(failed),
    );
  });
  it.each([
    { name: null },
    { email: null },
    { time_zone: "Invalid/Zone" },
    { time_zone: undefined },
    { role: null },
    { metadata: [] },
    { external_id: 1 },
  ])("fails closed for legacy/malformed attendee fields %j (Q4)", (patch) => {
    expect(() => decodeBooking(booking, [], [{ ...attendee, ...patch }])).toThrowError(
      expect.objectContaining(failed),
    );
  });
  it.each([null, [], 42])("rejects malformed rows %j", (value) => {
    expect(() => decodeBooking(value, [], [])).toThrowError(expect.objectContaining(failed));
    expect(() => decodeBooking(booking, [value], [])).toThrowError(expect.objectContaining(failed));
    expect(() => decodeBooking(booking, [], [value])).toThrowError(expect.objectContaining(failed));
    expect(() => decodeBlockedRange(value)).toThrowError(expect.objectContaining(failed));
    expect(() => decodeBookingEvent(value)).toThrowError(expect.objectContaining(failed));
  });
  it.each([{ type: "unknown" }, { payload: [] }, { occurred_at: `${startMs}.001` }])(
    "rejects malformed history %j",
    (patch) => {
      expect(() => decodeBookingEvent({ ...event, ...patch })).toThrowError(
        expect.objectContaining(failed),
      );
    },
  );
});

describe("booking compiled reads (ADR-0009/0016, R5/R6, DEC020–022)", () => {
  it("hydrates visible rows from one aggregate statement", async () => {
    const { executor, calls } = recording([
      [
        { ...booking, allocations: [allocation], attendees: [attendee] },
        { ...booking, id: "B" },
        { ...booking, id: "C", status: "invalid" },
      ],
    ]);
    const reads = createBookingReads(executor, "custom");
    const page = await reads.list({ tenantId: "a", limit: 2 });
    expect(page.items.map((row) => row.id)).toEqual(["A", "B"]);
    expect(page.items[1]).toMatchObject({ allocations: [], attendees: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params).toEqual(["a", "a", "a", 3]);
    expect(calls[0]?.sql).toContain('order by resource_id collate "C"');
    expect(calls[0]?.sql).toContain('order by ordinal, id collate "C"');
    for (const call of calls) {
      expect(call.sql).toContain('"custom".');
      expect(call.sql).toMatch(/"tenant_id" = \$\d/);
      expect(call.params[0]).toBe("a");
    }
    const next = recording([[{ ...booking, id: "C" }], [], []]);
    const final = await createBookingReads(next.executor).list({
      tenantId: "a",
      limit: 2,
      cursor: page.nextCursor!,
    });
    expect(final).toMatchObject({ items: [{ id: "C" }], nextCursor: null });
    expect(next.calls[0]?.sql).toContain('("starts_at", "id" collate "C") >');
    expect(next.calls[0]?.params).toEqual(["a", "a", "a", at, "B", 3]);
    for (const patch of [
      { tenantId: "b" },
      { resourceId: "r" },
      { bookingTypeId: "bt" },
      { status: "confirmed" as const },
      { range: { startsAt: at, endsAt: end } },
    ]) {
      await expect(
        reads.list({ tenantId: "a", limit: 2, cursor: page.nextCursor!, ...patch }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(calls).toHaveLength(1);
  });
  it("applies every filter to roots using a correlated tenant-bound EXISTS and booked overlap", async () => {
    const { executor, calls } = recording([[]]);
    await createBookingReads(executor).list({
      tenantId: "a",
      resourceId: "r",
      bookingTypeId: "bt",
      status: "cancelled",
      range: { startsAt: at, endsAt: end },
      limit: 5,
    });
    expect(calls).toHaveLength(1);
    const query = calls[0]!;
    expect(query.sql).toContain("tstzrange(starts_at, ends_at, '[)') &&");
    expect(query.sql).toContain("exists (select");
    expect(query.sql).toContain('"allocations"."tenant_id" = "booking"."bookings"."tenant_id"');
    expect(query.sql).toContain('"allocations"."booking_id" = "booking"."bookings"."id"');
    expect(query.sql).not.toContain("join");
    expect(query.params).toEqual(["a", "a", "a", "bt", "cancelled", at, end, "a", "r", 6]);
  });
  it("normalizes equivalent range offsets in cursor context", async () => {
    const r = recording([[booking, { ...booking, id: "B" }], [], []]);
    const page = await createBookingReads(r.executor).list({
      tenantId: "a",
      range: { startsAt: at, endsAt: end },
      limit: 1,
    });
    const next = recording([[]]);
    await createBookingReads(next.executor).list({
      tenantId: "a",
      range: { startsAt: "2025-11-02T01:30:00.123-04:00", endsAt: "2025-11-02T01:30:00.987-05:00" },
      cursor: page.nextCursor!,
      limit: 1,
    });
    expect(next.calls).toHaveLength(1);
  });
  it("gets aggregates and stops querying for missing roots", async () => {
    const { executor, calls } = recording([
      [{ ...booking, allocations: [allocation], attendees: [attendee] }],
      [],
    ]);
    const reads = createBookingReads(executor);
    expect(await reads.get({ tenantId: "a", id: "A" })).toMatchObject({
      id: "A",
      allocations: [{ resourceId: "r" }],
      attendees: [{ role: "attendee" }],
    });
    expect(await reads.get({ tenantId: "a", id: "missing" })).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.params).toEqual(["a", "a", "a", "A"]);
  });
  it("reads exclusive and active shared buffered overlap; empty resource IDs issue no SQL (C30–31, C37/D5)", async () => {
    const { executor, calls } = recording([[allocation]]);
    const reads = createBookingReads(executor);
    const range = { startMs: Number(startMs), endMs: Number(endMs) };
    expect(await reads.findBlocking({ tenantId: "a", resourceIds: [], range })).toEqual({
      blocked: [],
    });
    expect(calls).toHaveLength(0);
    expect(await reads.findBlocking({ tenantId: "a", resourceIds: ["r", "other"], range })).toEqual(
      { blocked: [decodeBlockedRange(allocation)] },
    );
    expect(calls[0]?.sql).toContain("tstzrange(blocked_starts_at, blocked_ends_at, '[)') &&");
    expect(calls[0]?.sql).toContain("and blocking union all");
    expect(calls[0]?.sql).toContain(`"capacity_mode" = 'shared'`);
    // Both branches skip a hold past its deadline, whether or not it has been swept.
    expect(
      calls[0]?.sql.split(`"bookings"."hold_expires_at" > statement_timestamp())`),
    ).toHaveLength(3);
    const branch = ["a", "r", "other", at, end, "held", "pending", "confirmed", 1, 0];
    expect(calls[0]?.params).toEqual([...branch, ...branch]);
  });
  it.each([0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN])(
    "rejects invalid resource budget %s before querying",
    async (maxPerResource) => {
      const { executor, calls } = recording([]);
      await expect(
        createBookingReads(executor).findBlocking({
          tenantId: "a",
          resourceIds: [],
          range: { startMs: 0, endMs: 1 },
          maxPerResource,
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { reason: "invalid_limit", value: "maxPerResource" },
      });
      expect(calls).toHaveLength(0);
    },
  );

  it("reads ordered events and live claims with bound identities and statement-time expiry", async () => {
    const r = recording([[event], [], [claim], []]);
    const events = createEventReads(r.executor, "custom");
    const claims = createIdempotencyReads(r.executor, "custom");
    expect(await events.list({ tenantId: "a", bookingId: "A" })).toEqual({
      events: [decodeBookingEvent(event)],
    });
    expect(await events.list({ tenantId: "a", bookingId: "missing" })).toEqual({ events: [] });
    expect(await claims.find({ tenantId: "a", scope: "create", key: "key" })).toEqual({
      scope: "create",
      key: "key",
      requestHash: "hash",
      bookingId: "A",
      expiresAt: end,
    });
    expect(await claims.find({ tenantId: "a", scope: "create", key: "missing" })).toBeNull();
    expect(r.calls[0]?.sql).toContain("order by sequence");
    expect(r.calls[2]?.sql).toContain("expires_at > statement_timestamp()");
    expect(r.calls[2]?.params).toEqual(["a", "create", "key"]);
    for (const call of r.calls) {
      expect(call.sql).toMatch(/"tenant_id" = \$\d/);
      expect(call.sql).toContain('"custom".');
      expect(call.params[0]).toBe("a");
    }
  });
  it.each([
    { hash_version: 2, reason: "idempotency_hash_version_unsupported" },
    { booking_id: null, reason: "idempotency_state_invalid" },
    { booking_id: "", reason: "idempotency_state_invalid" },
    { request_hash: null, reason: "row_decode_failed" },
    { expires_at: "invalid", reason: "row_decode_failed" },
  ])("rejects invalid active claim %j", async ({ reason, ...patch }) => {
    const r = recording([[{ ...claim, ...patch }]]);
    await expect(
      createIdempotencyReads(r.executor).find({ tenantId: "a", scope: "create", key: "key" }),
    ).rejects.toMatchObject({
      code: "ADAPTER_ERROR",
      details: expect.objectContaining({ reason }),
    });
  });
  it("sanitizes driver failures at every remaining read boundary", async () => {
    const executor: SqlExecutor = {
      async query() {
        throw new Error("private SQL");
      },
    };
    const reads = createBookingReads(executor);
    for (const run of [
      () => reads.get({ tenantId: "a", id: "A" }),
      () => reads.list({ tenantId: "a", limit: 1 }),
      () =>
        reads.findBlocking({
          tenantId: "a",
          resourceIds: ["r"],
          range: { startMs: Number(startMs), endMs: Number(endMs) },
        }),
      () => createEventReads(executor).list({ tenantId: "a", bookingId: "A" }),
      () => createIdempotencyReads(executor).find({ tenantId: "a", scope: "create", key: "key" }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "ADAPTER_ERROR",
        details: { reason: "driver_error" },
      });
    }
  });
});
