import { BookingError } from "@makerkit/booking";
import type { BookingReads, IdempotencyRecord } from "@makerkit/booking/adapter";
import { sql } from "kysely";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import {
  decodeRecord,
  decodeString,
  decodeTimestamp,
  timestampProjection,
} from "../rows/scalars.ts";
import { createReadDatabase, executeRead, tenantSelect } from "./compiler.ts";

function decodeClaim(value: unknown): IdempotencyRecord {
  const row = decodeRecord(value, "idempotency");
  if (row.hash_version !== 1) {
    throw new BookingError("ADAPTER_ERROR", "Unsupported idempotency hash version.", {
      details: { reason: "idempotency_hash_version_unsupported", value: "idempotency" },
    });
  }
  const blockClaim =
    row.scope === "blocks.create" ||
    row.scope === "blocks.reschedule" ||
    row.scope === "blocks.cancel";
  const target = blockClaim ? row.block_id : row.booking_id;
  const other = blockClaim ? row.booking_id : row.block_id;
  if (typeof target !== "string" || target.length === 0 || other != null) {
    throw new BookingError("ADAPTER_ERROR", "Invalid idempotency claim state.", {
      details: { reason: "idempotency_state_invalid", value: "idempotency" },
    });
  }
  return {
    scope: decodeString(row.scope, "scope"),
    key: decodeString(row.key, "key"),
    requestHash: decodeString(row.request_hash, "request_hash"),
    bookingId: blockClaim ? null : target,
    ...(blockClaim ? { blockId: target } : {}),
    expiresAt: decodeTimestamp(row.expires_at, "expires_at"),
  };
}
import { storageTime } from "./storage-time.ts";
import type { ClockReading } from "./storage-time.ts";
import { validateReadInput } from "./validation.ts";

/**
 * Builds tenant-bound claim reads. Expiry is evaluated at the injected clock's time, or at
 * database statement time without one (DEC014). All queries join the supplied transaction
 * when present.
 */
export function createIdempotencyReads(
  executor: SqlExecutor,
  schema = "booking",
  now?: ClockReading,
): BookingReads<SqlExecutor>["idempotency"] {
  const db = createReadDatabase(schema);
  return {
    async find(input, options) {
      validateReadInput(input, "find");
      const readExecutor = options?.transaction ?? executor;
      const { rows } = await executeRead(
        readExecutor,
        tenantSelect(db, "idempotency_keys", input.tenantId)
          .select([
            "scope",
            "key",
            "request_hash",
            "hash_version",
            "booking_id",
            "block_id",
            timestampProjection("expires_at").as("expires_at"),
          ])
          .where("scope", "=", input.scope)
          .where("key", "=", input.key)
          .where(sql<boolean>`expires_at > ${storageTime(now)}`)
          .compile(),
      );
      return rows.length === 0 ? null : decodeClaim(rows[0]);
    },
  };
}
