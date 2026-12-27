import { parseInstant, parseInterval } from "@makerkit/booking-core";
import type { Instant, InstantInput, Page } from "@makerkit/booking-core";
import type { BlockResult, BlockStore } from "../adapter.ts";
import { bookingMutationResult, invalidCommandResult } from "../internal/command-result.ts";
import { createOperationContext, type ServiceContext } from "../internal/context.ts";
import { decode, encode, normalizeFilters } from "../internal/cursor.ts";
import { createIdempotency } from "../internal/idempotency.ts";
import { validateOperationOptions } from "../internal/operation-options.ts";
import { validatePagination } from "../internal/pagination.ts";
import {
  assertIdentifier,
  assertString,
  parseField,
  snapshotInput,
  snapshotArray,
  validationError,
} from "../internal/validation.ts";
import type { MetadataSchemas } from "../metadata.ts";
import type { OperationOptions } from "../options.ts";
import type { InstantRangeInput } from "./availability.ts";

/** A full resource closure. A null end keeps the resource closed until cancellation. */
export interface BlockInterval {
  id: string;
  resourceId: string;
  startsAt: Instant;
  endsAt: Instant | null;
  cancelledAt: Instant | null;
}

/** Staff view. Private reasons never appear on ordinary block lists. */
export interface ResourceBlock extends BlockInterval {
  reason: string | null;
}

export interface CreateBlockInput {
  resourceId: string;
  startsAt: InstantInput;
  endsAt: InstantInput | null;
  reason?: string;
  idempotencyKey?: string;
}

export interface CancelBlockInput {
  id: string;
  idempotencyKey?: string;
}

export interface RescheduleBlockInput extends CancelBlockInput {
  startsAt: InstantInput;
  endsAt: InstantInput | null;
}
export type ListBlocksInput = (
  | { resourceId: string; resourceIds?: never }
  | { resourceIds: readonly string[]; resourceId?: never }
) & {
  range: InstantRangeInput;
  cursor?: string;
  limit?: number;
};

export interface BlocksNamespace<Tx = never> {
  /** Active closures overlapping [from, to), ordered by start, then ID. */
  list(input: ListBlocksInput, options?: OperationOptions<Tx>): Promise<Page<BlockInterval>>;
}

export interface StaffBlocksNamespace<Tx = never> extends BlocksNamespace<Tx> {
  list(input: ListBlocksInput, options?: OperationOptions<Tx>): Promise<Page<ResourceBlock>>;
  /** Occupy all seats, refusing collisions with active blocks and buffered bookings. */
  create(input: CreateBlockInput, options?: OperationOptions<Tx>): Promise<ResourceBlock>;
  /** Move or resize a closure on its current resource. */
  reschedule(input: RescheduleBlockInput, options?: OperationOptions<Tx>): Promise<ResourceBlock>;
  /** Release the entire closure. Repeated cancellation returns its original cancellation time. */
  cancel(input: CancelBlockInput, options?: OperationOptions<Tx>): Promise<ResourceBlock>;
}

type Context<Tx> = ServiceContext<Tx, MetadataSchemas>;

export function requireBlocks<Tx>(context: Context<Tx>): BlockStore<Tx> {
  if (!context.adapter.blocks) throw validationError("invalid_adapter", undefined, ["blocks"]);
  return context.adapter.blocks;
}

function validateText(value: string, path: string) {
  if (value.includes("\u0000") || /[\uD800-\uDFFF]/u.test(value)) {
    throw validationError("invalid_text", undefined, [path]);
  }
}

function validateKey(key: string | undefined) {
  if (key === undefined) return;
  assertIdentifier(key, ["idempotencyKey"]);
  validateText(key, "idempotencyKey");
}

function blockFromResult(result: BlockResult, startsAt?: string) {
  if (result.ok) return result.block;
  bookingMutationResult(result, startsAt);
  throw invalidCommandResult();
}

function blockResources(filter: ListBlocksInput) {
  const single = "resourceId" in filter;
  const multiple = "resourceIds" in filter;
  if (single === multiple) throw validationError("invalid_input", undefined, ["resourceIds"]);
  if (single) {
    assertIdentifier(filter.resourceId, ["resourceId"]);
    validateText(filter.resourceId, "resourceId");
    return [filter.resourceId];
  }
  const ids = snapshotArray(filter.resourceIds, ["resourceIds"], (length) => {
    if (!length || length > 100) throw validationError("out_of_range", length, ["resourceIds"]);
  }).map((id, i) => {
    assertIdentifier(id, ["resourceIds", i]);
    validateText(id, "resourceIds");
    return id;
  });
  return [...new Set(ids)].sort();
}

async function resourceFilter(ids: string[]) {
  if (ids.length === 1) return { resourceId: ids[0]! };
  // Keep a page of long identifiers within the cursor size limit.
  const bytes = new TextEncoder().encode(JSON.stringify(ids));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return { resourceIds: Array.from(new Uint8Array(digest)).join(".") };
}

function bounds(startsAt: InstantInput, endsAt: InstantInput | null) {
  const start = parseField(startsAt, ["startsAt"], parseInstant);
  const end = endsAt === null ? null : parseField(endsAt, ["endsAt"], parseInstant);
  if (end !== null && end <= start) throw validationError("invalid_interval", end, ["endsAt"]);
  return { startsAt: start, endsAt: end };
}

async function listBlocks<Tx>(
  context: Context<Tx>,
  tenantId: string,
  input: ListBlocksInput,
  includeReason: boolean,
  options?: OperationOptions<Tx>,
): Promise<Page<ResourceBlock>> {
  validateText(tenantId, "tenantId");
  const filter = snapshotInput(input);
  const resourceIds = blockResources(filter);
  const { from, to } = snapshotInput(filter.range, ["range"]);
  const range = parseField({ startsAt: from, endsAt: to }, ["range"], parseInterval);
  const { limit, cursor } = validatePagination(filter);
  const operationOptions = validateOperationOptions(context, options);
  const identity = await resourceFilter(resourceIds);
  const scope = {
    collection: "blocks" as const,
    tenantId,
    filters: normalizeFilters({ ...identity, ...range }),
  };
  const after = cursor === undefined ? undefined : decode(cursor, scope);
  const { blocks } = await requireBlocks(context).read(
    {
      tenantId,
      resourceIds,
      range,
      includeReason,
      limit: limit + 1,
      ...(after === undefined ? {} : { after: { startsAt: after.startsAt!, id: after.id } }),
    },
    operationOptions,
  );
  const items = blocks.slice(0, limit);
  const last = items.at(-1);
  const nextCursor =
    blocks.length > limit && last
      ? encode({
          v: 1,
          ...scope,
          after: { startsAt: last.startsAt, id: last.id },
        })
      : null;
  return { items, nextCursor };
}

export function createBlockReader<Tx>(context: Context<Tx>, tenantId: string): BlocksNamespace<Tx> {
  return {
    async list(input, options) {
      const { items, nextCursor } = await listBlocks(context, tenantId, input, false, options);
      return {
        items: items.map(({ id, resourceId, startsAt, endsAt, cancelledAt }) => ({
          id,
          resourceId,
          startsAt,
          endsAt,
          cancelledAt,
        })),
        nextCursor,
      };
    },
  };
}

export function createStaffBlocks<Tx>(
  context: Context<Tx>,
  tenantId: string,
): StaffBlocksNamespace<Tx> {
  return {
    list: (input, options) => listBlocks(context, tenantId, input, true, options),
    async create(input, options) {
      validateText(tenantId, "tenantId");
      const store = requireBlocks(context);
      const { resourceId, startsAt, endsAt, reason, idempotencyKey } = snapshotInput(input);
      assertIdentifier(resourceId, ["resourceId"]);
      validateText(resourceId, "resourceId");
      validateKey(idempotencyKey);
      const { startsAt: start, endsAt: end } = bounds(startsAt, endsAt);
      if (reason !== undefined) {
        assertString(reason, ["reason"]);
        validateText(reason, "reason");
        if (reason.length > 4000) throw validationError("out_of_range", reason, ["reason"]);
      }
      const scope = validateOperationOptions(context, options);
      const operation = createOperationContext(context, tenantId);
      const fields = { resourceId, startsAt: start, endsAt: end, reason: reason ?? null };
      const idempotency = await createIdempotency(
        operation,
        "blocks.create",
        idempotencyKey,
        fields,
      );
      const block = { ...fields, id: operation.generateId("blk"), cancelledAt: null };
      validateText(block.id, "id");
      const result = await store.write(
        { type: "block.create", tenantId, idempotency, block },
        scope,
      );
      return blockFromResult(result, start);
    },
    async reschedule(input, options) {
      validateText(tenantId, "tenantId");
      const store = requireBlocks(context);
      const { id, startsAt, endsAt, idempotencyKey } = snapshotInput(input);
      assertIdentifier(id, ["id"]);
      validateText(id, "id");
      validateKey(idempotencyKey);
      const scope = validateOperationOptions(context, options);
      const block = { id, ...bounds(startsAt, endsAt) };
      const idempotency = await createIdempotency(
        createOperationContext(context, tenantId),
        "blocks.reschedule",
        idempotencyKey,
        block,
      );
      const result = await store.write(
        { type: "block.reschedule", tenantId, idempotency, block },
        scope,
      );
      return blockFromResult(result, block.startsAt);
    },
    async cancel(input, options) {
      validateText(tenantId, "tenantId");
      const store = requireBlocks(context);
      const { id, idempotencyKey } = snapshotInput(input);
      assertIdentifier(id, ["id"]);
      validateText(id, "id");
      validateKey(idempotencyKey);
      const scope = validateOperationOptions(context, options);
      const operation = createOperationContext(context, tenantId);
      const idempotency = await createIdempotency(operation, "blocks.cancel", idempotencyKey, {
        id,
      });
      const result = await store.write({ type: "block.cancel", tenantId, idempotency, id }, scope);
      return blockFromResult(result);
    },
  };
}
