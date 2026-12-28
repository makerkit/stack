import { BookingError } from "@makerkit/booking";
import { describe, expect, it } from "vite-plus/test";
import type { CursorContext } from "../src/internal/cursor.ts";
import {
  decodeCursor,
  encodeCursor,
  finishPage,
  normalizeCursorFilters,
  validateLimit,
} from "../src/internal/cursor.ts";

// ADR-0016, PRD 09 DEC022, R5.
const context: CursorContext = {
  collection: "resources",
  tenantId: "tenant-台北",
  filters: { kind: "room" },
};
const token = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const payload = {
  v: 1,
  ...context,
  after: { id: "room-🗝" },
};
function invalid(fn: () => unknown, reason = "invalid_cursor") {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BookingError);
    expect((error as BookingError).toJSON()).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { reason, value: reason === "invalid_cursor" ? "cursor" : "limit" },
    });
    return;
  }
  throw new Error("Expected pagination validation to reject");
}

describe("versioned opaque cursors", () => {
  it.each(["resources", "schedules", "bookingTypes"] as const)(
    "round trips %s with UTF-8",
    (collection) => {
      const ctx = { ...context, collection };
      const encoded = encodeCursor(ctx, payload.after);
      expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeCursor(encoded, ctx)).toEqual(payload.after);
    },
  );

  it("preserves the original base64url format through the 16 KiB limit", () => {
    const overhead = Buffer.byteLength(JSON.stringify({ ...payload, after: { id: "" } }));
    const longest = { id: "x".repeat(12 * 1024 - overhead) };
    expect(token({ ...payload, after: longest })).toHaveLength(16 * 1024);
    for (const after of [payload.after, longest]) {
      const original = token({ ...payload, after });
      expect(encodeCursor(context, after)).toBe(original);
      expect(decodeCursor(original, context)).toEqual(after);
    }
  });

  it("rejects non-canonical trailing bits, a leading BOM and malformed UTF-8 inside JSON", () => {
    const canonical = token(payload);
    // This payload ends in a one-byte group. Changing the low bit preserves the decoded bytes.
    const alternate = canonical.slice(0, -1) + "R";
    expect(Buffer.from(alternate, "base64url").toString("base64url")).toBe(canonical);
    invalid(() => decodeCursor(alternate, context));
    const json = JSON.stringify(payload);
    invalid(() => decodeCursor(Buffer.from("\uFEFF" + json).toString("base64url"), context));
    const malformed = Buffer.from(json);
    malformed[malformed.indexOf("room-")] = 0xff;
    invalid(() => decodeCursor(malformed.toString("base64url"), context));
  });

  it("normalizes filter key order and offset range instants", () => {
    const ctx: CursorContext = {
      ...context,
      collection: "bookings",
      filters: {
        status: "confirmed",
        startsAt: "2026-11-16T10:00:00+08:00",
        endsAt: "2026-11-17T02:00:00Z",
        shared: false,
        resourceId: null,
      },
    };
    const canonical = {
      ...ctx,
      filters: {
        resourceId: null,
        shared: false,
        endsAt: "2026-11-17T02:00:00.000Z",
        startsAt: "2026-11-16T02:00:00.000Z",
        status: "confirmed",
      },
    };
    const after = { id: "b", startsAt: "2026-11-16T10:00:00+08:00" };
    const encoded = encodeCursor(ctx, after);
    expect(encoded).toBe(encodeCursor(canonical, after));
    expect(decodeCursor(encoded, canonical)).toEqual({
      id: "b",
      startsAt: "2026-11-16T02:00:00.000Z",
    });
    expect(Object.keys(normalizeCursorFilters(ctx.filters))).toEqual([
      "endsAt",
      "resourceId",
      "shared",
      "startsAt",
      "status",
    ]);
  });

  it.each([
    "",
    "=",
    "abc=",
    "a+b",
    "a/b",
    "a b",
    "a",
    "Zh",
    "x".repeat(16385),
    Buffer.from([0xff]).toString("base64url"),
    token("string"),
    token(null),
    token([]),
    token({}),
    token({ ...payload, v: 2 }),
    token({ ...payload, extra: true }),
    token({ ...payload, tenantId: "other" }),
    token({ ...payload, collection: "schedules" }),
    token({ ...payload, filters: { kind: "person" } }),
    token({ ...payload, filters: [] }),
    token({ ...payload, filters: { kind: 1 } }),
    token({ ...payload, filters: { kind: {} } }),
    token({ ...payload, after: null }),
    token({ ...payload, after: { id: "" } }),
    token({ ...payload, after: { id: 1 } }),
    token({ ...payload, after: { id: "b", startsAt: "2026-11-16T00:00:00Z" } }),
    Buffer.from("{").toString("base64url"),
  ])("rejects malformed or mismatched cursor %#", (cursor) =>
    invalid(() => decodeCursor(cursor, context)),
  );

  it.each([
    { id: "b" },
    { id: "b", startsAt: 1 },
    { id: "b", startsAt: "yesterday" },
    { id: "b", startsAt: "2026-02-30T00:00:00Z" },
    { id: "b", startsAt: "2026-11-16T24:00:00Z" },
    { id: "b", startsAt: "2026-11-16T00:00:00" },
    { id: "b", startsAt: "2026-13-16T00:00:00Z" },
    { id: "b", startsAt: "2026-11-16T00:00:00.0001Z" },
    { id: "b", startsAt: "2026-11-16T00:00:00Z", extra: true },
  ])("rejects invalid booking tuple %#", (after) => {
    const ctx = { ...context, collection: "bookings" as const };
    invalid(() => decodeCursor(token({ ...payload, collection: "bookings", after }), ctx));
  });

  it("bounds encoding and rejects malformed filter input without leaking values", () => {
    invalid(() => encodeCursor(context, { id: "x".repeat(16384) }));
    invalid(() => normalizeCursorFilters({ startsAt: "private" }));
    const bad = JSON.parse('{"kind":1}') as Record<string, string>;
    invalid(() => normalizeCursorFilters(bad));
    invalid(() => decodeCursor(token({ ...payload, filters: { startsAt: "bad" } }), context));
  });

  it("preserves prototype-like filter keys safely", () => {
    const filters = JSON.parse('{"__proto__":"room","constructor":null}') as Record<
      string,
      string | null
    >;
    const ctx = { ...context, filters };
    expect(decodeCursor(encodeCursor(ctx, { id: "a" }), ctx)).toEqual({ id: "a" });
  });

  it.each([0, -1, 1001, 1.1, NaN, Infinity])("rejects limit %s", (limit) =>
    invalid(() => validateLimit(limit), "invalid_limit"),
  );
  it.each([1, 1000])("accepts limit %s", (limit) => expect(validateLimit(limit)).toBe(limit));

  it("returns null for empty/final pages and uses the last retained row for lookahead", () => {
    expect(finishPage([], 1, context, (row: { id: string }) => row)).toEqual({
      items: [],
      nextCursor: null,
    });
    expect(finishPage([{ id: "a" }], 1, context, (row) => row)).toEqual({
      items: [{ id: "a" }],
      nextCursor: null,
    });
    const page = finishPage([{ id: "a" }, { id: "b" }, { id: "c" }], 2, context, (row) => row);
    expect(page.items).toEqual([{ id: "a" }, { id: "b" }]);
    expect(decodeCursor(page.nextCursor!, context)).toEqual({ id: "b" });
    expect(decodeCursor(encodeCursor(context, { id: "deleted-row" }), context)).toEqual({
      id: "deleted-row",
    });
  });
});

it.each([
  { startsAt: "0000-01-01T00:00:00Z", id: "x" },
  { startsAt: "0001-01-01T00:00:00+01:00", id: "x" },
  { startsAt: "9999-12-31T23:59:59-01:00", id: "x" },
  { startsAt: "2026-01-01T00:00:00Z", id: "a\u0000b" },
  { startsAt: "2026-01-01T00:00:00Z", id: "\ud800" },
  { startsAt: "2026-01-01T00:00:00Z", id: "\udc00" },
])("PS3: rejects unsafe forged cursor values %j", (after) => {
  const ctx: CursorContext = { ...context, collection: "bookings" };
  invalid(() => decodeCursor(token({ v: 1, ...ctx, after }), ctx));
});
