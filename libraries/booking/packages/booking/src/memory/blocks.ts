import { normalizeBlockQuery } from "./read-validation.ts";
import { fromEpochMs, isBlockingStatus } from "@makerkit/booking-core";
import type { BlockCommand, BlockQuery, BlockResult } from "../adapter.ts";
import type { ResourceBlock } from "../namespaces/blocks.ts";
import { compareText } from "../internal/compare-text.ts";
import { adapterError, key, type MemoryState } from "./state.ts";

function overlaps(block: ResourceBlock, start: string, end: string | null) {
  return (block.endsAt === null || block.endsAt > start) && (end === null || end > block.startsAt);
}

export function hasBlock(
  state: MemoryState,
  tenantId: string,
  resourceId: string,
  start: string,
  end: string | null,
  excludeId?: string,
) {
  for (const block of state.blocks.values()) {
    if (
      block.id !== excludeId &&
      block.tenantId === tenantId &&
      block.resourceId === resourceId &&
      block.cancelledAt === null &&
      overlaps(block, start, end)
    )
      return true;
  }
  return false;
}

function project(block: ResourceBlock, includeReason = true): ResourceBlock {
  const { id, resourceId, startsAt, endsAt, cancelledAt } = block;
  return {
    id,
    resourceId,
    startsAt,
    endsAt,
    cancelledAt,
    reason: includeReason ? block.reason : null,
  };
}

export function readBlocks(state: MemoryState, input: BlockQuery) {
  input = normalizeBlockQuery(input);
  const { tenantId, resourceIds, after, range } = input;
  const resources = new Set(resourceIds);
  const matches = [...state.blocks.values()].filter(
    (block) =>
      block.tenantId === tenantId &&
      block.cancelledAt === null &&
      resources.has(block.resourceId) &&
      overlaps(block, range.startsAt, range.endsAt) &&
      (!after ||
        block.startsAt > after.startsAt ||
        (block.startsAt === after.startsAt && compareText(block.id, after.id) > 0)),
  );
  matches.sort((a, b) => compareText(a.startsAt, b.startsAt) || compareText(a.id, b.id));
  return {
    blocks: matches.slice(0, input.limit).map((block) => project(block, input.includeReason)),
  };
}

function conflicts(
  state: MemoryState,
  tenantId: string,
  block: ResourceBlock,
  now: number,
  excludeId?: string,
) {
  if (hasBlock(state, tenantId, block.resourceId, block.startsAt, block.endsAt, excludeId))
    return true;
  for (const booking of state.bookings.values()) {
    if (booking.tenantId !== tenantId || !isBlockingStatus(booking.status)) continue;
    if (
      booking.status === "held" &&
      booking.holdExpiresAt &&
      Date.parse(booking.holdExpiresAt) <= now
    )
      continue;
    if (
      booking.allocations.some(
        (a) =>
          a.resourceId === block.resourceId && overlaps(block, a.blockedStartsAt, a.blockedEndsAt),
      )
    )
      return true;
  }
  return false;
}

/** Called with the adapter mutex. Publish only after every fallible check. */
export function writeBlock(state: MemoryState, command: BlockCommand, now: number): BlockResult {
  const { tenantId, idempotency } = command;
  if (idempotency) {
    if (Date.parse(idempotency.expiresAt) <= now)
      return { ok: false, reason: "idempotency_clock_skew" };
    const previous = state.claims.get(key(tenantId, idempotency.scope, idempotency.key));
    if (previous && Date.parse(previous.expiresAt) > now) {
      if (previous.requestHash !== idempotency.requestHash)
        return { ok: false, reason: "idempotency_mismatch" };
      const block = previous.blockId && state.blocks.get(key(tenantId, previous.blockId));
      if (!block) throw adapterError("idempotency_state_invalid");
      return { ok: true, block: project(block) };
    }
  }

  let block: ResourceBlock;
  if (command.type === "block.create") {
    block = command.block;
    const resource = state.resources.get(key(tenantId, block.resourceId));
    if (!resource || resource.archivedAt !== null) return { ok: false, reason: "not_found" };
    if (conflicts(state, tenantId, block, now)) return { ok: false, reason: "conflict" };
    if (state.blocks.has(key(tenantId, block.id))) throw adapterError("driver_error");
  } else if (command.type === "block.reschedule") {
    const current = state.blocks.get(key(tenantId, command.block.id));
    if (
      !current ||
      current.cancelledAt ||
      state.resources.get(key(tenantId, current.resourceId))?.archivedAt !== null
    )
      return { ok: false, reason: "not_found" };
    block = { ...current, startsAt: command.block.startsAt, endsAt: command.block.endsAt };
    if (conflicts(state, tenantId, block, now, current.id))
      return { ok: false, reason: "conflict" };
  } else {
    const current = state.blocks.get(key(tenantId, command.id));
    if (!current) return { ok: false, reason: "not_found" };
    block = { ...current, cancelledAt: current.cancelledAt ?? fromEpochMs(now) };
  }
  state.blocks.set(key(tenantId, block.id), { ...block, tenantId });
  if (idempotency) {
    state.claims.set(key(tenantId, idempotency.scope, idempotency.key), {
      ...idempotency,
      hashVersion: 1,
      bookingId: null,
      blockId: block.id,
    });
  }
  return { ok: true, block: project(block) };
}
