import type { BookingReads } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { decodeBookingEvent } from "../rows/booking.ts";
import { timestampProjection } from "../rows/scalars.ts";
import { createReadDatabase, executeRead, tenantSelect } from "./compiler.ts";
import { validateReadInput } from "./validation.ts";

/** Builds tenant-bound history reads ordered by per-booking write sequence. All queries join the supplied transaction when present. */
export function createEventReads(
  executor: SqlExecutor,
  schema = "booking",
): BookingReads<SqlExecutor>["events"] {
  const db = createReadDatabase(schema);
  return {
    async list(input, options) {
      validateReadInput(input, "events");
      const readExecutor = options?.transaction ?? executor;
      const { rows } = await executeRead(
        readExecutor,
        tenantSelect(db, "booking_events", input.tenantId)
          .select([
            "id",
            "tenant_id",
            "booking_id",
            "type",
            sql<number>`sequence`.as("sequence"),
            "payload",
            timestampProjection("occurred_at").as("occurred_at"),
          ])
          .where("booking_id", "=", input.bookingId)
          .orderBy(sql`sequence`)
          .compile(),
      );
      return { events: rows.map(decodeBookingEvent) };
    },
  };
}
