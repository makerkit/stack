import { BookingError } from "@makerkit/booking";
import { fromEpochMs, parseInterval } from "@makerkit/booking/adapter";
import type { BookingReads } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { decodeBlockedRange } from "../rows/booking.ts";
import { timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, tenantSelect } from "./compiler.ts";
import { notOverdueHold } from "./storage-time.ts";
import type { ClockReading } from "./storage-time.ts";
import { validateReadInput } from "./validation.ts";

type FindBlocking = BookingReads<SqlExecutor>["bookings"]["findBlocking"];

export function createBlockingRead(
  executor: SqlExecutor,
  db: ReturnType<typeof createReadDatabase>,
  now?: ClockReading,
): FindBlocking {
  return async (input, options) => {
    validateReadInput(input, "findBlocking");
    if (input.resourceIds.length === 0) return { blocked: [] };

    const readExecutor = options?.transaction ?? executor;
    const range = parseInterval({
      startsAt: fromEpochMs(input.range.startMs),
      endsAt: fromEpochMs(input.range.endMs),
    });
    const candidates = tenantSelect(db, "allocations", input.tenantId)
      .select([
        "resource_id",
        "booking_id",
        "seats",
        timestampProjection("blocked_starts_at").as("blocked_starts_at"),
        timestampProjection("blocked_ends_at").as("blocked_ends_at"),
      ])
      .where("resource_id", "in", input.resourceIds)
      .where(
        sql<boolean>`tstzrange(blocked_starts_at, blocked_ends_at, '[)') && tstzrange(${range.startsAt}::timestamptz, ${range.endsAt}::timestamptz, '[)')`,
      );

    // An overdue hold keeps its status and its exclusion claim until a booking command or
    // the expiry sweep touches it, but it no longer reserves the range.
    const reserving = candidates.where((eb) =>
      eb.exists(
        eb
          .selectFrom("bookings")
          .select("bookings.id")
          .whereRef("bookings.tenant_id", "=", "allocations.tenant_id")
          .whereRef("bookings.id", "=", "allocations.booking_id")
          .where("bookings.status", "in", ["held", "pending", "confirmed"])
          .where(notOverdueHold("bookings", now))
          // Keep the PK probe correlated to the bounded interval candidates.
          .limit(1)
          .offset(0),
      ),
    );
    const shared = reserving.where("capacity_mode", "=", sql.lit("shared"));
    const matches = reserving.where(sql<boolean>`blocking`).unionAll(shared);

    if (input.maxPerResource === undefined) {
      const query = sql<Awaited<ReturnType<typeof matches.execute>>[number]>`
        SELECT * FROM (${matches}) AS candidates
        ORDER BY resource_id COLLATE "C", blocked_starts_at::numeric, booking_id COLLATE "C"`;
      const { rows } = await executeRead(readExecutor, query.compile(db));
      return { blocked: rows.map(decodeBlockedRange) };
    }

    // More than (distinct resources × budget) matching rows guarantees at
    // least one individual resource overflow, regardless of visitation order.
    const totalBudget = BigInt(new Set(input.resourceIds).size) * BigInt(input.maxPerResource);
    const maxSqlLimit = 9223372036854775807n;
    const lookahead = totalBudget < maxSqlLimit ? totalBudget + 1n : maxSqlLimit;
    const capped = matches.limit(sql<number>`${lookahead.toString()}::bigint`);
    type Row = Awaited<ReturnType<typeof capped.execute>>[number] & { overflow: boolean };

    // Count the bounded candidates once. On overflow return one diagnostic row
    // instead of sorting, transferring and decoding thousands of unusable ranges.
    const query = sql<Row>`
      WITH candidates AS MATERIALIZED ${capped},
      budget AS MATERIALIZED (
        SELECT EXISTS (
          SELECT 1
          FROM candidates
          GROUP BY resource_id
          HAVING count(*) > ${input.maxPerResource}::bigint
        ) AS overflow
      )
      SELECT budget.overflow, candidates.*
      FROM budget
      LEFT JOIN candidates ON NOT budget.overflow
      WHERE budget.overflow OR candidates.resource_id IS NOT NULL
      ORDER BY candidates.resource_id COLLATE "C", candidates.blocked_starts_at::numeric, candidates.booking_id COLLATE "C"`;
    const { rows } = await executeRead(readExecutor, query.compile(db));
    if (rows[0]?.overflow === true) {
      throw new BookingError("VALIDATION_FAILED", "Too many busy ranges for one resource.", {
        details: {
          reason: "busy_ranges_too_large",
          value: String(input.maxPerResource + 1),
          path: [],
        },
      });
    }
    return { blocked: rows.map(decodeBlockedRange) };
  };
}
