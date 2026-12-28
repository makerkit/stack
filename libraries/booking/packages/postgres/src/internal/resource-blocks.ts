import { BookingError, isBookingError } from "@makerkit/booking";
import type { ResourceBlock } from "@makerkit/booking";
import type { BlockQuery, BlockCommand, BlockResult } from "@makerkit/booking/adapter";
import { parseInstant } from "@makerkit/booking/adapter";
import { runOnSession, withSerializedSavepoint, type SqlExecutor } from "@makerkit/stack-kit/sql";
import { sql } from "kysely";
import { decodeCommandResult } from "./command-codec.ts";
import {
  concurrencyError,
  driverError,
  isTransactionAbortCode,
  normalizeDriverError,
} from "./driver-errors.ts";
import { runOwnedTransaction } from "./execute-command.ts";
import { createReadDatabase, executeRead, tenantSelect } from "./reads/compiler.ts";
import { normalizeBlockQuery } from "./reads/validation.ts";
import type { ClockReading } from "./reads/storage-time.ts";
import {
  decodeRecord,
  decodeString,
  decodeNullableString,
  decodeTimestamp,
  decodeNullableTimestamp,
  rowDecodeFailed,
  timestampProjection,
} from "./rows/scalars.ts";
import { quoteSchemaName } from "./schema-name.ts";

function instant(value: unknown): string {
  try {
    return parseInstant(decodeString(value, "resource_blocks.timestamp"));
  } catch {
    return rowDecodeFailed("resource_blocks.timestamp");
  }
}

function nullableInstant(value: unknown): string | null {
  return value === null ? null : instant(value);
}

function decodeBlock(value: unknown, projected: boolean): ResourceBlock {
  const block = decodeRecord(value, "resource_blocks");
  return {
    id: decodeString(block.id, "resource_blocks.id"),
    resourceId: decodeString(block.resource_id, "resource_blocks.resource_id"),
    startsAt: projected ? decodeTimestamp(block.starts_at, "starts_at") : instant(block.starts_at),
    endsAt: projected
      ? decodeNullableTimestamp(block.ends_at, "ends_at")
      : nullableInstant(block.ends_at),
    reason: decodeNullableString(block.reason, "resource_blocks.reason"),
    cancelledAt: nullableInstant(block.cancelled_at),
  };
}

export async function readBlocks(
  executor: SqlExecutor,
  schema: string,
  input: BlockQuery,
  tx?: SqlExecutor,
) {
  input = normalizeBlockQuery(input);
  if (!input.resourceIds.length) return { blocks: [] };
  const db = createReadDatabase(schema);
  const { range, after } = input;
  const id = sql`id collate "C"`;
  let query = tenantSelect(db, "resource_blocks", input.tenantId)
    .select([
      "id",
      "resource_id",
      "cancelled_at",
      (input.includeReason ? sql`reason` : sql`null`).as("reason"),
      timestampProjection("starts_at").as("starts_at"),
      timestampProjection("ends_at").as("ends_at"),
    ])
    .where("resource_id", "in", input.resourceIds)
    .where("cancelled_at", "is", null)
    .where(
      sql<boolean>`tstzrange(starts_at,ends_at,'[)') && tstzrange(${range.startsAt}::timestamptz,${range.endsAt}::timestamptz,'[)')`,
    );
  if (after) {
    query = query.where(
      sql<boolean>`(starts_at,${id}) > (${after.startsAt}::timestamptz,${after.id}::text collate "C")`,
    );
  }
  const compiled = query
    .orderBy("starts_at", "asc")
    .orderBy(id, "asc")
    .limit(input.limit)
    .compile();
  const run = () => executeRead(tx ?? executor, compiled);
  const { rows } = await (tx ? runOnSession(tx, run) : run());
  return { blocks: rows.map((row) => decodeBlock(row, true)) };
}

function prepareBlockCommand(input: BlockCommand): BlockCommand {
  try {
    const command = structuredClone(input);
    if (command.idempotency)
      command.idempotency.expiresAt = parseInstant(command.idempotency.expiresAt);
    if (command.type === "block.cancel") return command;
    if (command.type !== "block.create" && command.type !== "block.reschedule") throw driverError();
    if (command.type === "block.create") {
      const { block } = command;
      if (
        block.cancelledAt !== null ||
        (block.reason !== null && (!block.reason || block.reason.length > 4000))
      ) {
        throw driverError();
      }
    } else {
      const { block } = command;
      if ("resourceId" in block || "reason" in block || "cancelledAt" in block) throw driverError();
    }
    const { block } = command;
    block.startsAt = parseInstant(block.startsAt);
    if (block.endsAt !== null) {
      block.endsAt = parseInstant(block.endsAt);
      if (block.endsAt <= block.startsAt) throw driverError();
    }
    return command;
  } catch (error) {
    if (isBookingError(error, "VALIDATION_FAILED")) throw error;
    throw new BookingError("ADAPTER_ERROR", "Invalid block command.", {
      details: { reason: "command_invalid", value: "command" },
    });
  }
}

export async function writeBlock(
  executor: SqlExecutor,
  schema: string,
  input: BlockCommand,
  now?: ClockReading,
  tx?: SqlExecutor,
): Promise<BlockResult> {
  const command = prepareBlockCommand(input);
  const statement = `SELECT ${quoteSchemaName(schema)}.execute_command($1::text::jsonb) AS result`;
  const run = async (session: SqlExecutor): Promise<BlockResult> => {
    const wire = JSON.stringify({
      ...command,
      v: command.type === "block.reschedule" ? 14 : 13,
      now: now?.(),
    });
    const { rows } = await session.query<{ result: unknown }>(statement, [wire]);
    const result = decodeRecord(rows.length === 1 ? rows[0]?.result : undefined, "block_result");
    if (result.ok === true) {
      const block = decodeRecord(result.block, "resource_blocks");
      if (block.tenant_id !== command.tenantId) return rowDecodeFailed("resource_blocks.tenant_id");
      return { ok: true, block: decodeBlock(block, false) };
    }
    // The block extension returns skew as a typed refusal. The booking codec throws it.
    if (
      result.ok === false &&
      result.reason === "idempotency_clock_skew" &&
      Object.keys(result).length === 2
    ) {
      return { ok: false, reason: "idempotency_clock_skew" };
    }
    const failure = decodeCommandResult(result);
    if (failure.ok) throw driverError();
    return failure;
  };
  try {
    if (tx) return await withSerializedSavepoint(tx, run);
    if (!executor.transaction) return await run(executor);
    return await runOwnedTransaction(
      { query: executor.query.bind(executor), transaction: executor.transaction.bind(executor) },
      run,
    );
  } catch (error) {
    if (isBookingError(error)) throw error;
    if (isTransactionAbortCode(normalizeDriverError(error).code)) throw concurrencyError();
    throw driverError();
  }
}
