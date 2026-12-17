import { describe, expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createBookingReads } from "../src/internal/reads/bookings.ts";
import { createBookingTypeReads } from "../src/internal/reads/booking-types.ts";
import { createScheduleReads } from "../src/internal/reads/schedules.ts";
import { createResourceReads } from "../src/internal/reads/resources.ts";
import { createEventReads } from "../src/internal/reads/events.ts";
import { createIdempotencyReads } from "../src/internal/reads/idempotency.ts";

function fixture() {
  const statements: string[] = [];
  const executor: SqlExecutor = {
    async query<R>(statement: string) {
      statements.push(statement);
      return { rows: [] as R[] };
    },
  };
  return {
    statements,
    reads: {
      bookings: createBookingReads(executor),
      bookingTypes: createBookingTypeReads(executor),
      schedules: createScheduleReads(executor),
      resources: createResourceReads(executor),
      events: createEventReads(executor),
      idempotency: createIdempotencyReads(executor),
    },
  };
}

describe("review 2 read boundaries", () => {
  it("CC1: includes all children in the root SQL statement for get and list", async () => {
    const { reads, statements } = fixture();
    for (const [reader, tables] of [
      [reads.bookings, ["allocations", "attendees"]],
      [reads.schedules, ["schedule_rules", "schedule_overrides"]],
      [reads.bookingTypes, ["booking_type_assignments"]],
    ] as const) {
      await reader.get({ tenantId: "t", id: "id" });
      await reader.list({ tenantId: "t", limit: 10 });
      for (const statement of statements.splice(0)) {
        for (const table of tables) expect(statement).toContain(`"${table}"`);
        expect(statement).toMatch(/jsonb_agg\(.+order by/s);
      }
    }
  });

  it("PR9/MP11: rejects invalid text at every read boundary before SQL", async () => {
    const { reads, statements } = fixture();
    for (const text of ["bad\0text", "bad\ud800", "bad\udfff"]) {
      const cases: [() => Promise<unknown>, string][] = [
        [() => reads.resources.get({ tenantId: text, id: "id" }), "tenantId"],
        [() => reads.resources.get({ tenantId: "t", id: text }), "id"],
        [() => reads.resources.list({ tenantId: "t", kind: text, limit: 1 }), "kind"],
        [() => reads.schedules.list({ tenantId: "t", resourceId: text, limit: 1 }), "resourceId"],
        [() => reads.bookingTypes.get({ tenantId: "t", id: text }), "id"],
        [() => reads.schedules.get({ tenantId: "t", id: text }), "id"],
        [() => reads.bookings.get({ tenantId: "t", id: text }), "id"],
        [() => reads.bookingTypes.list({ tenantId: text, limit: 1 }), "tenantId"],
        [
          () => reads.bookings.list({ tenantId: "t", bookingTypeId: text, limit: 1 }),
          "bookingTypeId",
        ],
        [
          () =>
            reads.bookings.findBlocking({
              tenantId: "t",
              resourceIds: [text],
              range: { startMs: 0, endMs: 1 },
            }),
          "resourceIds[0]",
        ],
        [() => reads.events.list({ tenantId: "t", bookingId: text }), "bookingId"],
        [() => reads.resources.list({ tenantId: "t", cursor: text, limit: 1 }), "cursor"],
        [() => reads.bookings.list({ tenantId: "t", resourceId: text, limit: 1 }), "resourceId"],
        [
          () =>
            reads.bookings.list({
              tenantId: "t",
              range: { startsAt: text, endsAt: "2030-01-01T00:00:00Z" },
              limit: 1,
            }),
          "range.startsAt",
        ],
        [() => reads.idempotency.find({ tenantId: "t", scope: text, key: "k" }), "scope"],
        [() => reads.idempotency.find({ tenantId: "t", scope: "s", key: text }), "key"],
      ];
      for (const [run, path] of cases) {
        await expect(run()).rejects.toMatchObject({
          code: "VALIDATION_FAILED",
          details: { reason: "invalid_text", value: path },
        });
      }
    }
    expect(statements).toEqual([]);
  });

  it("preserves valid Unicode pairs in read parameters", async () => {
    const { reads, statements } = fixture();
    await expect(reads.resources.get({ tenantId: "租户🌍", id: "r😀" })).resolves.toBeNull();
    expect(statements).toHaveLength(1);
  });

  it("CC10: rejects malformed shapes with field paths before SQL", async () => {
    const { reads, statements } = fixture();
    const cases: [object, string, unknown, string][] = [
      [reads.events, "list", null, "input"],
      [reads.bookingTypes, "list", null, "input"],
      [reads.bookings, "get", undefined, "input"],
      [reads.resources, "list", { tenantId: "t", limit: "5" }, "limit"],
      [reads.resources, "list", { tenantId: "t", kind: null, limit: 1 }, "kind"],
      [reads.resources, "get", {}, "tenantId"],
      [reads.resources, "list", { tenantId: "t", kind: 5, limit: 1 }, "kind"],
      [reads.schedules, "list", { tenantId: "t", shared: "yes", limit: 1 }, "shared"],
      [reads.bookings, "list", { tenantId: "t", status: "unknown", limit: 1 }, "status"],
      [reads.bookings, "list", { tenantId: "t", range: null, limit: 1 }, "range"],
      [reads.bookings, "findBlocking", { tenantId: "t", resourceIds: "r1" }, "resourceIds"],
      [reads.bookings, "findBlocking", { tenantId: "t", resourceIds: [], range: null }, "range"],
      [
        reads.bookings,
        "findBlocking",
        { tenantId: "t", resourceIds: [2], range: { startMs: 0, endMs: 1 } },
        "resourceIds[0]",
      ],
      [
        reads.bookings,
        "findBlocking",
        { tenantId: "t", resourceIds: [], range: { startMs: "0", endMs: 1 } },
        "range.startMs",
      ],
      [reads.idempotency, "find", { tenantId: "t", scope: null, key: "k" }, "scope"],
    ];
    for (const range of [
      { startsAt: 5, endsAt: "2030-01-01T00:00:00Z" },
      { startsAt: "invalid", endsAt: "2030-01-01T00:00:00Z" },
    ]) {
      cases.push([reads.bookings, "list", { tenantId: "t", range, limit: 1 }, "range.startsAt"]);
    }
    for (const range of [
      { startMs: NaN, endMs: 1 },
      { startMs: 1.5, endMs: 2 },
      { startMs: 253402300800000, endMs: 253402300800001 },
    ]) {
      cases.push([
        reads.bookings,
        "findBlocking",
        { tenantId: "t", range, resourceIds: [] },
        "range.startMs",
      ]);
    }
    for (const [reader, method, input, path] of cases) {
      const call = (reader as Record<string, (input: unknown) => Promise<unknown>>)[method]!;
      await expect(call(input)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        details: { value: path },
      });
    }
    expect(statements).toEqual([]);
  });
});
