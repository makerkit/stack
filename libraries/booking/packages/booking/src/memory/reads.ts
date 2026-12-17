import { readClockMs } from "../internal/clock.ts";
import { validationError } from "../internal/validation.ts";
import { countBookingsByPeriod } from "./booking-limit-counts.ts";
import { compareText } from "../internal/compare-text.ts";
import { BookingError, fromEpochMs, parseInstant, parseInterval } from "@makerkit/booking-core";
import type { Clock, Page } from "@makerkit/booking-core";
import type { BlockedRange, BookingReads } from "../adapter.ts";
import type { MemoryTransaction } from "./adapter.ts";
import { adapterError, key } from "./state.ts";
import type { MemoryState } from "./state.ts";

import { findRanges } from "./ranges.ts";
import { validateReadInput } from "./read-validation.ts";

type Options = { transaction?: MemoryTransaction };
type Filters = Record<string, string | boolean | null>;
type Collection = "resources" | "schedules" | "bookingTypes" | "bookings";
type Position = { id: string; startsAt?: string };

function invalid(reason: "invalid_cursor" | "invalid_limit"): never {
  throw new BookingError("VALIDATION_FAILED", "Invalid pagination state.", {
    details: { reason, value: reason === "invalid_cursor" ? "cursor" : "limit" },
  });
}

const INSTANT_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function cursorInstant(value: string): string {
  if (!INSTANT_PATTERN.test(value)) return invalid("invalid_cursor");
  return parseInstant(value);
}

function normalizeFilters(filters: Filters): Filters {
  const entries: [string, string | boolean | null][] = [];

  for (const name of Object.keys(filters).sort()) {
    let value = filters[name];

    if (typeof value !== "string" && typeof value !== "boolean" && value !== null) {
      return invalid("invalid_cursor");
    }

    if ((name === "startsAt" || name === "endsAt") && typeof value === "string") {
      value = cursorInstant(value);
    }

    entries.push([name, value]);
  }

  return Object.fromEntries(entries);
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeBinary(binary: string): string {
  const cursor = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  if (cursor.length > 16384) return invalid("invalid_cursor");
  return cursor;
}

function encode(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
  return encodeBinary(binary);
}

function decode(
  cursor: string,
  context: { collection: Collection; tenantId: string; filters: Filters },
): Position {
  try {
    if (typeof cursor !== "string" || cursor.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(cursor))
      return invalid("invalid_cursor");
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    );
    if (encodeBinary(binary) !== cursor || !object(payload)) return invalid("invalid_cursor");
    if (
      Object.keys(payload).length !== 5 ||
      payload.v !== 1 ||
      payload.collection !== context.collection ||
      payload.tenantId !== context.tenantId ||
      !object(payload.filters)
    )
      return invalid("invalid_cursor");
    if (
      JSON.stringify(normalizeFilters(payload.filters as Filters)) !==
      JSON.stringify(context.filters)
    )
      return invalid("invalid_cursor");

    const after = payload.after;
    if (
      !object(after) ||
      typeof after.id !== "string" ||
      after.id.length === 0 ||
      after.id.includes("\u0000") ||
      /[\uD800-\uDFFF]/u.test(after.id)
    )
      return invalid("invalid_cursor");

    if (context.collection === "bookings") {
      if (Object.keys(after).length !== 2 || typeof after.startsAt !== "string")
        return invalid("invalid_cursor");
      return { id: after.id, startsAt: cursorInstant(after.startsAt) };
    }

    if (Object.keys(after).length !== 1) return invalid("invalid_cursor");
    return { id: after.id };
  } catch {
    return invalid("invalid_cursor");
  }
}

function comparePosition(a: Position, b: Position): number {
  if (a.startsAt !== undefined && b.startsAt !== undefined) {
    const difference = compareText(a.startsAt, b.startsAt);
    if (difference !== 0) return difference;
  }
  return compareText(a.id, b.id);
}

function page<T extends { tenantId: string; id: string }>(
  rows: T[],
  input: { tenantId: string; cursor?: string; limit: number },
  collection: Collection,
  filters: Filters,
  position: (row: T) => Position = (row) => ({ id: row.id }),
): Page<T> {
  // Adapter maximum is 1000; public services impose the stricter maximum of 100.
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1000)
    return invalid("invalid_limit");
  const context = { collection, tenantId: input.tenantId, filters: normalizeFilters(filters) };
  const after = input.cursor === undefined ? undefined : decode(input.cursor, context);
  const ordered = rows.filter(
    (row) =>
      row.tenantId === input.tenantId &&
      (after === undefined || comparePosition(position(row), after) > 0),
  );
  ordered.sort((a, b) => comparePosition(position(a), position(b)));
  const items = ordered.slice(0, input.limit);
  const last = items.at(-1);
  const nextCursor =
    ordered.length > input.limit && last !== undefined
      ? encode({ v: 1, ...context, after: position(last) })
      : null;

  return cloneRead({ items, nextCursor });
}

/** Builds detached tenant-scoped reads over committed or transaction-local state. */
export function createReads(
  state: (options?: Options) => MemoryState,
  clock: Clock,
): BookingReads<MemoryTransaction> {
  return {
    resources: {
      async get(input, options) {
        validateReadInput(input, "get");
        return cloneRead(state(options).resources.get(key(input.tenantId, input.id)) ?? null);
      },
      async list(input, options) {
        validateReadInput(input, "list");
        const rows = [...state(options).resources.values()];
        const matching = rows.filter((row) => input.kind === undefined || row.kind === input.kind);
        return page(matching, input, "resources", { kind: input.kind ?? null });
      },
    },
    schedules: {
      async get(input, options) {
        validateReadInput(input, "get");
        return cloneRead(state(options).schedules.get(key(input.tenantId, input.id)) ?? null);
      },
      async list(input, options) {
        validateReadInput(input, "list");
        const rows = [...state(options).schedules.values()];
        const matching = rows.filter(
          (row) =>
            (input.resourceId === undefined || row.resourceId === input.resourceId) &&
            (input.shared === undefined || (row.resourceId === null) === input.shared),
        );
        return page(matching, input, "schedules", {
          resourceId: input.resourceId ?? null,
          shared: input.shared ?? null,
        });
      },
    },
    bookingTypes: {
      async get(input, options) {
        validateReadInput(input, "get");
        return cloneRead(state(options).bookingTypes.get(key(input.tenantId, input.id)) ?? null);
      },
      async list(input, options) {
        validateReadInput(input, "list");
        return page([...state(options).bookingTypes.values()], input, "bookingTypes", {});
      },
    },
    bookings: {
      async get(input, options) {
        validateReadInput(input, "get");
        return cloneRead(state(options).bookings.get(key(input.tenantId, input.id)) ?? null);
      },
      async list(input, options) {
        validateReadInput(input, "list");
        const range = input.range === undefined ? undefined : parseInterval(input.range);
        const rows = [...state(options).bookings.values()];
        const matching = rows.filter(
          (row) =>
            (input.resourceId === undefined ||
              row.allocations.some((allocation) => allocation.resourceId === input.resourceId)) &&
            (input.bookingTypeId === undefined || row.bookingTypeId === input.bookingTypeId) &&
            (input.status === undefined || row.status === input.status) &&
            (range === undefined || (row.startsAt < range.endsAt && range.startsAt < row.endsAt)),
        );
        return page(
          matching,
          input,
          "bookings",
          {
            resourceId: input.resourceId ?? null,
            bookingTypeId: input.bookingTypeId ?? null,
            status: input.status ?? null,
            startsAt: range?.startsAt ?? null,
            endsAt: range?.endsAt ?? null,
          },
          (row) => ({ startsAt: row.startsAt, id: row.id }),
        );
      },
      async listDueHolds(input, options) {
        validateReadInput(input, "listDueHolds");
        const snapshot = state(options);
        const now = readClockMs(clock);
        const holds = [...(snapshot.activeHolds.get(input.tenantId) ?? [])]
          .map(([id, deadline]) => ({ id, deadline: Date.parse(deadline) }))
          .filter(({ deadline }) => deadline <= now)
          .sort((a, b) => a.deadline - b.deadline || compareText(a.id, b.id))
          .slice(0, input.limit)
          .map(({ id }) => ({
            id,
            version: snapshot.bookings.get(key(input.tenantId, id))!.version,
          }));
        return { holds };
      },
      async listSeries(input, options) {
        validateReadInput(input, "listSeries");
        const snapshot = state(options);
        const ids = snapshot.seriesMembers.get(key(input.tenantId, input.seriesId));
        const bookings = [...(ids ?? [])]
          .sort(([left], [right]) => left - right)
          .map(([, id]) => snapshot.bookings.get(key(input.tenantId, id))!);
        return cloneRead({ bookings });
      },
      async countForLimits(input, options) {
        validateReadInput(input, "countForLimits");
        return {
          counts: countBookingsByPeriod(
            state(options).bookings.values(),
            input.tenantId,
            input.bookingTypeId,
            input.periods,
            readClockMs(clock),
            input.excludeBookingId,
          ),
        };
      },
      async findBlocking(input, options) {
        validateReadInput(input, "findBlocking");
        const snapshot = state(options);
        if (input.resourceIds.length === 0) return { blocked: [] };
        const range = parseInterval({
          startsAt: fromEpochMs(input.range.startMs),
          endsAt: fromEpochMs(input.range.endMs),
        });
        const blocked: BlockedRange[] = [];
        const startMs = Date.parse(range.startsAt);
        const endMs = Date.parse(range.endsAt);
        const overdue = overdueHolds(snapshot, input.tenantId, readClockMs(clock));

        for (const resourceId of new Set(input.resourceIds)) {
          const identity = key(input.tenantId, resourceId);
          const first = blocked.length;
          const append = (entry: BlockedRange) => {
            if (
              input.maxPerResource !== undefined &&
              blocked.length - first >= input.maxPerResource
            ) {
              throw validationError("busy_ranges_too_large", input.maxPerResource + 1);
            }
            blocked.push(entry);
          };
          for (const shared of snapshot.sharedRanges.get(identity)?.values() ?? []) {
            if (overdue.has(shared.bookingId)) continue;
            if (shared.startMs < endMs && shared.endMs > startMs) append({ ...shared });
          }
          const root = snapshot.blockingRanges.get(identity);
          for (const rangeNode of findRanges(root, range.startsAt, range.endsAt)) {
            if (overdue.has(rangeNode.bookingId)) continue;
            append({
              resourceId,
              bookingId: rangeNode.bookingId,
              startMs: Date.parse(rangeNode.start),
              endMs: Date.parse(rangeNode.end),
            });
          }
        }

        blocked.sort(
          (a, b) =>
            compareText(a.resourceId, b.resourceId) ||
            a.startMs - b.startMs ||
            compareText(a.bookingId, b.bookingId),
        );
        return { blocked };
      },
    },
    events: {
      async list(input, options) {
        validateReadInput(input, "list");
        validateReadInput(input, "events");
        const events = [...state(options).events.values()].filter(
          (event) => event.tenantId === input.tenantId && event.bookingId === input.bookingId,
        );
        events.sort((a, b) => a.sequence - b.sequence);
        return cloneRead({ events });
      },
    },
    idempotency: {
      async find(input, options) {
        validateReadInput(input, "find");
        const claim = state(options).claims.get(key(input.tenantId, input.scope, input.key));
        if (claim === undefined || Date.parse(claim.expiresAt) <= readClockMs(clock)) return null;
        const { hashVersion: _hashVersion, ...record } = claim;
        return cloneRead(record);
      },
    },
  };
}

/** Holds past their deadline: they no longer reserve capacity, swept or not. */
function overdueHolds(snapshot: MemoryState, tenantId: string, now: number): Set<string> {
  const overdue = new Set<string>();
  for (const [bookingId, deadline] of snapshot.activeHolds.get(tenantId) ?? []) {
    if (Date.parse(deadline) <= now) overdue.add(bookingId);
  }
  return overdue;
}

function cloneRead<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    throw adapterError("row_decode_failed");
  }
}
