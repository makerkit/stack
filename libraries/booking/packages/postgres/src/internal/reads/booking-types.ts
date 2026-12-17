import type { BookingReads } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { CursorContext } from "../cursor.ts";
import { finishPage } from "../cursor.ts";
import { decodeBookingType } from "../rows/booking-type.ts";
import { timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, paginateQuery, tenantSelect } from "./compiler.ts";
import { aggregateRows, childRows } from "./aggregate.ts";
import { validateReadInput } from "./validation.ts";

/** Builds tenant-bound booking-type reads with assignments in the same SQL snapshot. All queries join the supplied transaction when present. */
export function createBookingTypeReads(
  executor: SqlExecutor,
  schema = "booking",
): BookingReads<SqlExecutor>["bookingTypes"] {
  const db = createReadDatabase(schema);
  const root = (tenantId: string) => {
    const assignments = tenantSelect(db, "booking_type_assignments", tenantId)
      .select(["resource_id", "schedule_id"])
      .whereRef("booking_type_assignments.booking_type_id", "=", sql.ref("booking_types.id"))
      .whereRef("booking_type_assignments.tenant_id", "=", sql.ref("booking_types.tenant_id"));

    return tenantSelect(db, "booking_types", tenantId).select([
      "id",
      "tenant_id",
      "version",
      "name",
      "slug",
      "duration_minutes",
      "slot_interval_minutes",
      "buffer_before_minutes",
      "buffer_after_minutes",
      "min_notice_minutes",
      "booking_window",
      sql<number | null>`(to_jsonb("booking_types")->>'per_day_limit')::int`.as("per_day_limit"),
      sql<number | null>`(to_jsonb("booking_types")->>'per_week_limit')::int`.as("per_week_limit"),
      sql<string | null>`to_jsonb("booking_types")->>'limit_time_zone'`.as("limit_time_zone"),
      sql<boolean | null>`(to_jsonb("booking_types")->>'requires_confirmation')::boolean`.as(
        "requires_confirmation",
      ),
      sql<string | null>`to_jsonb("booking_types")->>'assignment_strategy'`.as(
        "assignment_strategy",
      ),
      "metadata",
      timestampProjection("created_at").as("created_at"),
      timestampProjection("updated_at").as("updated_at"),
      timestampProjection("archived_at").as("archived_at"),
      aggregateRows(assignments, sql`resource_id collate "C"`).as("booking_type_assignments"),
    ]);
  };
  type Root = Awaited<ReturnType<ReturnType<typeof root>["execute"]>>[number];
  function hydrate(roots: Root[]) {
    return roots.map((row) =>
      decodeBookingType(row, childRows(row.booking_type_assignments, "booking_type_assignments")),
    );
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
      const context: CursorContext = {
        collection: "bookingTypes",
        tenantId: input.tenantId,
        filters: {},
      };
      const { rows } = await executeRead(
        readExecutor,
        paginateQuery(root(input.tenantId), context, input).compile(),
      );
      const page = finishPage(rows, input.limit, context, (row) => ({ id: row.id }));
      return {
        items: hydrate(page.items),
        nextCursor: page.nextCursor,
      };
    },
  };
}
