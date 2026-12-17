import { assertId } from "@makerkit/stack-kit";
import type { Clock } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { readInstant } from "./instant.ts";
import { invalidId, invalidInput, UsageMeteringError } from "./errors.ts";

export { isUsageMeteringError, UsageMeteringError } from "./errors.ts";
export type { UsageMeteringErrorCode } from "./errors.ts";

/** An instant as a `Date` or an ISO 8601 string. */
export type Instant = Date | string;

export type UsageEventInput = {
  meter: string;
  /** Unique per tenant and meter; a replay with the same values is a duplicate. */
  key: string;
  /** Positive, or a nonzero signed delta for a correction. */
  quantity: bigint;
  /**
   * When the usage happened. Omitted: the clock's time, or the database clock without one; a
   * correction defaults to its original's time.
   */
  occurredAt?: Instant;
  /** The key of the original event this one corrects. */
  adjustmentOf?: string;
};

export type RecordResult = {
  status: "recorded" | "duplicate" | "original_missing" | "occurred_at_mismatch";
};

export type UsageWindowInput = { meter: string; from: Instant; to: Instant };

export type UsageTotal = { quantity: bigint; events: bigint };

/** Usage in one UTC day; `day` is that day's midnight as an ISO string. */
export type DailyUsage = { day: string; quantity: bigint; events: bigint };

/** The validated event a store appends. */
export type StoredUsageEvent = {
  readonly tenantId: string;
  readonly meter: string;
  readonly key: string;
  readonly quantity: bigint;
  /** The caller's time, which a replay or correction must match; `null` when omitted. */
  readonly occurredAt: Date | null;
  /** The time to store when `occurredAt` is omitted; `null` for the database clock. */
  readonly defaultOccurredAt: Date | null;
  readonly adjustmentOf: string | null;
};

export type StoredUsageWindow = {
  readonly tenantId: string;
  readonly meter: string;
  readonly from: Date;
  readonly to: Date;
};

/** What a store reports for an append; the service turns `key_conflict` into an error. */
export type AppendResult = { status: RecordResult["status"] | "key_conflict" };

/** Storage port of the usage ledger. `postgresUsageStore` implements it. */
export interface UsageStore {
  append(event: StoredUsageEvent): Promise<AppendResult>;
  sum(window: StoredUsageWindow): Promise<UsageTotal>;
  /** One entry per UTC day that intersects the window, oldest first, zero-filled. */
  daily(window: StoredUsageWindow): Promise<DailyUsage[]>;
  /** The same store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): UsageStore;
}

/** Usage of one authenticated tenant. */
export interface UsageMeterClient {
  readonly tenantId: string;
  /**
   * Appends an event.
   *
   * @throws `UsageMeteringError` `KEY_CONFLICT` when the key holds a different event.
   */
  record(event: UsageEventInput): Promise<RecordResult>;
  /** Exact totals over `[from, to)`. */
  total(window: UsageWindowInput): Promise<UsageTotal>;
  /** Totals per UTC day over `[from, to)`, for usage charts. Windows span at most 1,000 days. */
  totals(window: UsageWindowInput & { groupBy: "day" }): Promise<DailyUsage[]>;
}

export interface UsageMeterService {
  forTenant(tenantId: string): UsageMeterClient;
  /** The same service with its store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): UsageMeterService;
}

export type UsageMeterOptions = {
  store: UsageStore;
  /** Supplies the time of untimed originals. Defaults to the database clock. */
  clock?: Clock;
};

/** The PostgreSQL bigint maximum, so every accepted delta fits the stored column. */
const maxDelta = 9_223_372_036_854_775_807n;
const maxDays = 1000;
const day = 86_400_000;

function assertQuantity({ quantity, adjustmentOf }: UsageEventInput): void {
  if (typeof quantity !== "bigint") throw invalidInput("quantity", "not_bigint");
  if (quantity === 0n) throw invalidInput("quantity", "zero");
  if (quantity > maxDelta || quantity < -maxDelta) throw invalidInput("quantity", "out_of_range");
  // Only a correction of another event may be negative.
  if (adjustmentOf === undefined && quantity < 0n) throw invalidInput("quantity", "negative");
}

/** Parses and copies an instant, so later caller mutation cannot change stored values. */
function toInstant(value: unknown, path: string): Date {
  const time = readInstant(value);
  if (typeof time === "string") throw invalidInput(path, time);
  return new Date(time);
}

/** Validates an event in input order and resolves its times, without reading the store. */
function readEvent(
  tenantId: string,
  event: UsageEventInput,
  clock: Clock | undefined,
): StoredUsageEvent {
  if (typeof event !== "object" || event === null) throw invalidInput("event", "not_object");
  assertId(event.meter, "meter", invalidId);
  assertId(event.key, "key", invalidId);
  if (event.adjustmentOf !== undefined) {
    assertId(event.adjustmentOf, "adjustmentOf", invalidId);
    if (event.adjustmentOf === event.key) throw invalidInput("adjustmentOf", "adjusts_itself");
  }
  assertQuantity(event);
  const occurredAt =
    event.occurredAt === undefined ? null : toInstant(event.occurredAt, "occurredAt");
  return {
    tenantId,
    meter: event.meter,
    key: event.key,
    quantity: event.quantity,
    occurredAt,
    defaultOccurredAt:
      clock && occurredAt === null && event.adjustmentOf === undefined
        ? toInstant(clock.now(), "clock")
        : null,
    adjustmentOf: event.adjustmentOf ?? null,
  };
}

function readWindow(tenantId: string, window: UsageWindowInput): StoredUsageWindow {
  if (typeof window !== "object" || window === null) throw invalidInput("window", "not_object");
  assertId(window.meter, "meter", invalidId);
  const from = toInstant(window.from, "from");
  const to = toInstant(window.to, "to");
  if (from.getTime() >= to.getTime()) throw invalidInput("to", "not_after_from");
  return { tenantId, meter: window.meter, from, to };
}

/** Creates the usage meter over a store. Tenancy comes from `forTenant`. */
export function createUsageMeter({ store, clock }: UsageMeterOptions): UsageMeterService {
  function bind(bound: UsageStore): UsageMeterService {
    return {
      forTenant(tenantId) {
        assertId(tenantId, "tenantId", invalidId);
        return {
          tenantId,
          async record(event) {
            // Validate before reading `append`, so invalid input never touches the store.
            const stored = readEvent(tenantId, event, clock);
            const { status } = await bound.append(stored);
            if (status === "key_conflict") {
              throw new UsageMeteringError(
                "KEY_CONFLICT",
                "The key already holds a different usage event.",
                { details: { reason: "different_event" } },
              );
            }
            return { status };
          },
          async total(window) {
            return bound.sum(readWindow(tenantId, window));
          },
          async totals(window) {
            const stored = readWindow(tenantId, window);
            if (window.groupBy !== "day") throw invalidInput("groupBy", "unsupported");
            const firstDay = Math.floor(stored.from.getTime() / day) * day;
            const days = Math.ceil((stored.to.getTime() - firstDay) / day);
            if (days > maxDays) throw invalidInput("to", "too_many_days");
            return bound.daily(stored);
          },
        };
      },
      inTransaction(tx) {
        return bind(bound.inTransaction(tx));
      },
    };
  }
  return bind(store);
}

/** A total or daily entry with its `bigint` fields as decimal strings. */
export type JsonSafe<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };

/**
 * Converts the `bigint` fields of a total or daily entry to decimal strings, which
 * `JSON.stringify` accepts and which keep values above `Number.MAX_SAFE_INTEGER` exact.
 *
 * @example
 * ```ts
 * Response.json(toJsonSafe(await usage.total({ meter: "api", from, to })));
 * ```
 */
export function toJsonSafe<T extends UsageTotal | DailyUsage>(value: T): JsonSafe<T> {
  const copy: Record<string, unknown> = {};
  for (const [field, entry] of Object.entries(value)) {
    copy[field] = typeof entry === "bigint" ? entry.toString() : entry;
  }
  return copy as JsonSafe<T>;
}
