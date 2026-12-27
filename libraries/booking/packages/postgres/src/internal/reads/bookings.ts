import { normalizeResourceIds, resourceFilter } from "@makerkit/booking/adapter";
import { rowDecodeFailed } from "../rows/scalars.ts";
import { fromEpochMs, parseInterval } from "@makerkit/booking/adapter";
import type { Interval } from "@makerkit/booking";
import type { BookingReads } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { CursorContext } from "../cursor.ts";
import { finishPage } from "../cursor.ts";
import { decodeBooking } from "../rows/booking.ts";
import { decodeTimestamp, timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, paginateQuery, tenantSelect } from "./compiler.ts";
import { createBlockingRead } from "./blocking.ts";
import { aggregateRows, childRows } from "./aggregate.ts";
import { notOverdueHold, storageTime } from "./storage-time.ts";
import type { ClockReading } from "./storage-time.ts";
import { validateReadInput } from "./validation.ts";

/** Builds tenant-bound booking aggregates and half-open buffered-overlap reads. All queries join the supplied transaction when present. */
export function createBookingReads(
  executor: SqlExecutor,
  schema = "booking",
  now?: ClockReading,
): BookingReads<SqlExecutor>["bookings"] {
  const db = createReadDatabase(schema);
  const root = (tenantId: string) => {
    const allocations = tenantSelect(db, "allocations", tenantId)
      .select([
        "resource_id",
        timestampProjection("starts_at").as("starts_at"),
        timestampProjection("ends_at").as("ends_at"),
        "seats",
        timestampProjection("blocked_starts_at").as("blocked_starts_at"),
        timestampProjection("blocked_ends_at").as("blocked_ends_at"),
      ])
      .whereRef("allocations.booking_id", "=", sql.ref("bookings.id"))
      .whereRef("allocations.tenant_id", "=", sql.ref("bookings.tenant_id"));

    const attendees = tenantSelect(db, "attendees", tenantId)
      .select(["name", "email", "time_zone", "external_id", "role", "metadata", "id", "ordinal"])
      .whereRef("attendees.booking_id", "=", sql.ref("bookings.id"))
      .whereRef("attendees.tenant_id", "=", sql.ref("bookings.tenant_id"));

    return tenantSelect(db, "bookings", tenantId).select([
      "id",
      "tenant_id",
      "booking_type_id",
      "series_id",
      "series_index",
      "approval_required",
      "status",
      "version",
      "metadata",
      "cancellation_reason",
      timestampProjection("starts_at").as("starts_at"),
      timestampProjection("ends_at").as("ends_at"),
      timestampProjection("hold_expires_at").as("hold_expires_at"),
      timestampProjection("cancelled_at").as("cancelled_at"),
      timestampProjection("created_at").as("created_at"),
      timestampProjection("updated_at").as("updated_at"),
      aggregateRows(allocations, sql`resource_id collate "C"`).as("allocations"),
      aggregateRows(attendees, sql`ordinal, id collate "C"`).as("attendees"),
    ]);
  };
  type Root = Awaited<ReturnType<ReturnType<typeof root>["execute"]>>[number];

  function hydrate(roots: Root[]) {
    return roots.map((row) =>
      decodeBooking(
        row,
        childRows(row.allocations, "allocations"),
        childRows(row.attendees, "attendees"),
      ),
    );
  }

  type ListInput = Parameters<BookingReads<SqlExecutor>["bookings"]["list"]>[0];

  function filterBookingRoots(input: ListInput, range: Interval | undefined) {
    let query = root(input.tenantId);

    if (input.bookingTypeId !== undefined) {
      query = query.where("booking_type_id", "=", input.bookingTypeId);
    }

    if (input.status !== undefined) query = query.where("status", "=", input.status);

    if (range !== undefined) {
      query = query.where(
        sql<boolean>`tstzrange(starts_at, ends_at, '[)') && tstzrange(${range.startsAt}::timestamptz, ${range.endsAt}::timestamptz, '[)')`,
      );
    }

    const resources = input.resourceId === undefined ? input.resourceIds : [input.resourceId];
    if (resources !== undefined) {
      // EXISTS keeps root pagination independent of the number of matching children.
      const allocation = tenantSelect(db, "allocations", input.tenantId)
        .select("booking_id")
        .whereRef("allocations.tenant_id", "=", sql.ref("bookings.tenant_id"))
        .whereRef("allocations.booking_id", "=", sql.ref("bookings.id"))
        .where("resource_id", "in", resources);
      query = query.where(sql<boolean>`exists ${allocation}`);
    }

    return query;
  }

  return {
    async get(input, options) {
      validateReadInput(input, "get");
      const readExecutor = options?.transaction ?? executor;
      const { rows } = await executeRead(
        readExecutor,
        root(input.tenantId).where("id", "=", input.id).compile(),
      );
      return hydrate(rows)[0] ?? null;
    },
    async list(input, options) {
      validateReadInput(input, "list");
      const readExecutor = options?.transaction ?? executor;
      // Capture request scope and bounds before the asynchronous cursor digest.
      input = { ...input };
      const range = input.range === undefined ? undefined : parseInterval(input.range);
      const ids = input.resourceIds === undefined ? undefined : normalizeResourceIds(input);
      const identity =
        ids === undefined ? { resourceId: input.resourceId ?? null } : await resourceFilter(ids);
      const context: CursorContext = {
        collection: "bookings",
        tenantId: input.tenantId,
        filters: {
          ...identity,
          bookingTypeId: input.bookingTypeId ?? null,
          status: input.status ?? null,
          startsAt: range?.startsAt ?? null,
          endsAt: range?.endsAt ?? null,
        },
      };
      const query = filterBookingRoots(ids ? { ...input, resourceIds: ids } : input, range);

      // Qualify the column so ORDER BY uses the timestamp, not its projected numeric-text alias.
      const paginated = paginateQuery(query, context, input)
        .clearOrderBy()
        .orderBy("bookings.starts_at")
        .orderBy(sql`id collate "C"`);
      const { rows } = await executeRead(readExecutor, paginated.compile());
      const page = finishPage(rows, input.limit, context, (row) => ({
        id: row.id,
        startsAt: decodeTimestamp(row.starts_at, "starts_at"),
      }));

      return {
        items: hydrate(page.items),
        nextCursor: page.nextCursor,
      };
    },
    async listDueHolds(input, options) {
      validateReadInput(input, "listDueHolds");
      const { rows } = await executeRead(
        options?.transaction ?? executor,
        tenantSelect(db, "bookings", input.tenantId)
          .select(["id", "version"])
          .where("status", "=", sql.lit("held"))
          .where("hold_expires_at", "is not", null)
          .where(sql<boolean>`hold_expires_at <= ${storageTime(now)}`)
          .orderBy("hold_expires_at")
          .orderBy(sql`id COLLATE "C"`)
          .limit(input.limit)
          .compile(),
      );
      return {
        holds: rows.map(({ id, version }) => {
          if (typeof id !== "string" || !id || !Number.isSafeInteger(version) || version < 1) {
            return rowDecodeFailed("due_hold");
          }
          return { id, version };
        }),
      };
    },
    async listSeries(input, options) {
      validateReadInput(input, "listSeries");
      const { rows } = await executeRead(
        options?.transaction ?? executor,
        root(input.tenantId)
          .where("series_id", "=", input.seriesId)
          .orderBy("series_index")
          .limit(52)
          .compile(),
      );
      return { bookings: hydrate(rows) };
    },
    async countForLimits(input, options) {
      validateReadInput(input, "countForLimits");
      if (input.periods.length === 0) return { counts: [] };
      const periods = JSON.stringify(
        input.periods.map(({ startMs, endMs }, ordinal) => ({
          period_start: fromEpochMs(startMs),
          period_end: fromEpochMs(endMs),
          ordinal,
        })),
      );
      const excluded =
        input.excludeBookingId === undefined ? sql`` : sql`AND b.id <> ${input.excludeBookingId}`;
      // Bind serialized periods as text so postgres.js does not encode them as JSON again.
      const query = sql<{ count: string }>`
        SELECT (
          SELECT count(*)::text FROM ${sql.table(`${schema}.bookings`)} b
          WHERE b.tenant_id = ${input.tenantId}
            AND b.booking_type_id = ${input.bookingTypeId}
            AND b.status IN ('held', 'pending', 'confirmed')
            AND ${notOverdueHold("b", now)}
            AND tstzrange(b.starts_at, b.ends_at, '[)') &&
                tstzrange(period.period_start, period.period_end, '[)')
            ${excluded}
        ) AS count
        FROM jsonb_to_recordset(${periods}::text::jsonb)
          AS period(period_start timestamptz, period_end timestamptz, ordinal integer)
        ORDER BY period.ordinal`;
      const { rows } = await executeRead(options?.transaction ?? executor, query.compile(db));
      const counts = rows.map(({ count }) => {
        const parsed = Number(count);
        if (typeof count !== "string" || !/^\d+$/.test(count) || !Number.isSafeInteger(parsed)) {
          return rowDecodeFailed("count");
        }
        return parsed;
      });
      return { counts };
    },
    findBlocking: createBlockingRead(executor, db, now),
  };
}
