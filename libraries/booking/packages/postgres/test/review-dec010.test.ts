import { describe, expect, it } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createResourceReads } from "../src/internal/reads/resources.ts";
import { createScheduleReads } from "../src/internal/reads/schedules.ts";
import { createBookingTypeReads } from "../src/internal/reads/booking-types.ts";
import { createBookingReads } from "../src/internal/reads/bookings.ts";
import { createEventReads } from "../src/internal/reads/events.ts";
import { createIdempotencyReads } from "../src/internal/reads/idempotency.ts";
import { decodeResource } from "../src/internal/rows/resource.ts";
import { decodeSchedule } from "../src/internal/rows/schedule.ts";
import { decodeBookingType } from "../src/internal/rows/booking-type.ts";

const row = {
  id: "r",
  tenant_id: "a",
  version: 1,
  kind: "person",
  name: "Host",
  default_schedule_id: null,
  metadata: {},
  archived_at: null,
  created_at: "0",
  updated_at: "0",
  resource_id: null,
  time_zone: "UTC",
  slug: null,
  duration_minutes: 30,
  slot_interval_minutes: 30,
  buffer_before_minutes: 0,
  buffer_after_minutes: 0,
  min_notice_minutes: 0,
  booking_window: { kind: "rolling", days: 30 },
};
const decoders = [
  { name: "resource", decode: (value: unknown) => decodeResource(value) },
  { name: "schedule", decode: (value: unknown) => decodeSchedule(value, [], []) },
  { name: "booking type", decode: (value: unknown) => decodeBookingType(value, []) },
];

describe("DEC010 versions and read transactions", () => {
  it.each(decoders)("$name exposes and validates safe positive versions", ({ decode }) => {
    expect(decode({ ...row, version: 7 })).toMatchObject({ version: 7 });
    for (const version of [undefined, null, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => decode({ ...row, version })).toThrowError(
        expect.objectContaining({
          code: "ADAPTER_ERROR",
          details: { reason: "row_decode_failed", value: "version" },
        }),
      );
    }
  });

  it("every read method uses the supplied executor", async () => {
    const pool: SqlExecutor = {
      async query() {
        throw new Error("pool must not be used");
      },
    };
    let calls = 0;
    const transaction: SqlExecutor = {
      async query<R>() {
        calls++;
        return { rows: [] as R[] };
      },
    };
    const options = { transaction };
    const get = { tenantId: "a", id: "r" };
    const list = { tenantId: "a", limit: 10 };
    const resources = createResourceReads(pool);
    const schedules = createScheduleReads(pool);
    const bookingTypes = createBookingTypeReads(pool);
    const bookings = createBookingReads(pool);
    await resources.get(get, options);
    await resources.list(list, options);
    await schedules.get(get, options);
    await schedules.list(list, options);
    await bookingTypes.get(get, options);
    await bookingTypes.list(list, options);
    await bookings.get(get, options);
    await bookings.list(list, options);
    await bookings.findBlocking(
      { tenantId: "a", resourceIds: ["r"], range: { startMs: 0, endMs: 1 } },
      options,
    );
    await createEventReads(pool).list({ tenantId: "a", bookingId: "b" }, options);
    await createIdempotencyReads(pool).find({ tenantId: "a", scope: "create", key: "k" }, options);
    expect(calls).toBe(11);
  });

  it("aggregate statements use the supplied executor", async () => {
    const pool: SqlExecutor = {
      async query() {
        throw new Error("pool must not be used");
      },
    };
    const queries: string[] = [];
    const transaction: SqlExecutor = {
      async query<R>(sql: string) {
        queries.push(sql);
        const bookingRow = {
          ...row,
          booking_type_id: "bt",
          status: "confirmed",
          starts_at: "0",
          ends_at: "1000",
          cancelled_at: null,
          cancellation_reason: null,
          allocations: [],
          attendees: [],
        };

        if (sql.includes('from "booking"."bookings"')) {
          return { rows: [bookingRow] as R[] };
        }

        const configurationRoot =
          sql.includes('from "booking"."schedules"') ||
          sql.includes('from "booking"."booking_types"');

        return {
          rows: (configurationRoot
            ? [{ ...row, schedule_rules: [], schedule_overrides: [], booking_type_assignments: [] }]
            : []) as R[],
        };
      },
    };
    await createScheduleReads(pool).get({ tenantId: "a", id: "r" }, { transaction });
    await createBookingTypeReads(pool).list({ tenantId: "a", limit: 10 }, { transaction });
    await createScheduleReads(pool).list({ tenantId: "a", limit: 10 }, { transaction });
    await createBookingTypeReads(pool).get({ tenantId: "a", id: "r" }, { transaction });
    await createBookingReads(pool).get({ tenantId: "a", id: "r" }, { transaction });
    await createBookingReads(pool).list({ tenantId: "a", limit: 10 }, { transaction });
    expect(queries).toHaveLength(6);
  });
});
