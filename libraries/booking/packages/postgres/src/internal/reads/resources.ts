import type { BookingReads } from "@makerkit/booking/adapter";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { CursorContext } from "../cursor.ts";
import { finishPage } from "../cursor.ts";
import { decodeResource } from "../rows/resource.ts";
import { timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, paginateQuery, tenantSelect } from "./compiler.ts";
import { validateReadInput } from "./validation.ts";

/** Builds tenant-bound resource reads without opening a connection. All queries join the supplied transaction when present. */
export function createResourceReads(
  executor: SqlExecutor,
  schema = "booking",
): BookingReads<SqlExecutor>["resources"] {
  const db = createReadDatabase(schema);
  const root = (tenantId: string) =>
    tenantSelect(db, "resources", tenantId).select([
      "id",
      "tenant_id",
      "version",
      "kind",
      "capacity",
      "name",
      "default_schedule_id",
      "metadata",
      timestampProjection("created_at").as("created_at"),
      timestampProjection("updated_at").as("updated_at"),
      timestampProjection("archived_at").as("archived_at"),
    ]);
  return {
    async get(input, options) {
      validateReadInput(input, "get");
      const readExecutor = options?.transaction ?? executor;
      const { rows } = await executeRead(
        readExecutor,
        root(input.tenantId).where("id", "=", input.id).compile(),
      );
      return rows.length === 0 ? null : decodeResource(rows[0]);
    },
    async list(input, options) {
      validateReadInput(input, "list");
      const readExecutor = options?.transaction ?? executor;
      const context: CursorContext = {
        collection: "resources",
        tenantId: input.tenantId,
        filters: { kind: input.kind ?? null },
      };
      let query = root(input.tenantId);
      if (input.kind !== undefined) query = query.where("kind", "=", input.kind);
      const { rows } = await executeRead(
        readExecutor,
        paginateQuery(query, context, input).compile(),
      );
      return finishPage(rows.map(decodeResource), input.limit, context, (row) => ({ id: row.id }));
    },
  };
}
