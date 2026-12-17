import type { BookingReads } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { CursorContext } from "../cursor.ts";
import { finishPage } from "../cursor.ts";
import { decodeSchedule } from "../rows/schedule.ts";
import { timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, paginateQuery, tenantSelect } from "./compiler.ts";
import { aggregateRows, childRows } from "./aggregate.ts";
import { validateReadInput } from "./validation.ts";

/** Builds tenant-bound schedule reads; resource/shared filters intersect when both are supplied. All queries join the supplied transaction when present. */
export function createScheduleReads(
  executor: SqlExecutor,
  schema = "booking",
): BookingReads<SqlExecutor>["schedules"] {
  const db = createReadDatabase(schema);
  const root = (tenantId: string) => {
    const rules = tenantSelect(db, "schedule_rules", tenantId)
      .select(["weekday", "start_minute", "end_minute"])
      .whereRef("schedule_rules.schedule_id", "=", sql.ref("schedules.id"))
      .whereRef("schedule_rules.tenant_id", "=", sql.ref("schedules.tenant_id"));

    const overrides = tenantSelect(db, "schedule_overrides", tenantId)
      .select([
        sql<unknown>`to_char(${sql.ref("date")}, 'YYYY-MM-DD')`.as("date"),
        "start_minute",
        "end_minute",
        "mode",
      ])
      .whereRef("schedule_overrides.schedule_id", "=", sql.ref("schedules.id"))
      .whereRef("schedule_overrides.tenant_id", "=", sql.ref("schedules.tenant_id"));

    return tenantSelect(db, "schedules", tenantId).select([
      "id",
      "tenant_id",
      "version",
      "resource_id",
      "name",
      "time_zone",
      timestampProjection("created_at").as("created_at"),
      timestampProjection("updated_at").as("updated_at"),
      aggregateRows(rules, sql`weekday, start_minute, end_minute`).as("schedule_rules"),
      aggregateRows(overrides, sql`date, start_minute, end_minute, mode collate "C"`).as(
        "schedule_overrides",
      ),
    ]);
  };
  type Root = Awaited<ReturnType<ReturnType<typeof root>["execute"]>>[number];
  function hydrate(roots: Root[]) {
    return roots.map((row) =>
      decodeSchedule(
        row,
        childRows(row.schedule_rules, "schedule_rules"),
        childRows(row.schedule_overrides, "schedule_overrides"),
      ),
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
        collection: "schedules",
        tenantId: input.tenantId,
        filters: { resourceId: input.resourceId ?? null, shared: input.shared ?? null },
      };
      let query = root(input.tenantId);
      if (input.resourceId !== undefined) query = query.where("resource_id", "=", input.resourceId);
      if (input.shared !== undefined)
        query = query.where("resource_id", input.shared ? "is" : "is not", null);
      const { rows } = await executeRead(
        readExecutor,
        paginateQuery(query, context, input).compile(),
      );
      const page = finishPage(rows, input.limit, context, (row) => ({ id: row.id }));
      return {
        items: hydrate(page.items),
        nextCursor: page.nextCursor,
      };
    },
  };
}
