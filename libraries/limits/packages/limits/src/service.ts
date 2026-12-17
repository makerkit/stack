import { assertId } from "@makerkit/stack-kit";
import type { Clock } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { admitUsage } from "./accounting.ts";
import { invalidId, invalidInput, LimitsError } from "./errors.ts";
import {
  assertQuantity,
  remaining,
  resolveAllowance,
  type Allowance,
  type AllowanceSource,
} from "./policy.ts";
import type { LedgerEntry, LedgerReader, LimitsStore, MeterScope } from "./store.ts";
import type { UsagePeriod, UsageWindow } from "./windows.ts";

/** What an allowance source callback receives. */
export type SourceContext = {
  readonly tenantId: string;
  /** The allowance key being resolved (the meter name for a meter). */
  readonly key: string;
  /**
   * The executor of the current operation: inside a meter mutation, its transaction, after
   * the meter lock; for `inTransaction(tx)`, the host transaction; otherwise the store's
   * executor for meter reads, or `null`.
   */
  readonly executor: SqlExecutor | null;
};

/** A fixed list of sources, or a callback that reads them per tenant (possibly from SQL). */
export type Sources<Source> =
  | readonly Source[]
  | ((context: SourceContext) => readonly Source[] | Promise<readonly Source[]>);

/** A meter: its usage window. Its cap is the allowance with the meter's name. */
export type MeterDefinition = { readonly window: UsageWindow };

export type MeterDefinitions = Readonly<Record<string, MeterDefinition>>;

/** No meters: `meter()` accepts no name. */
export type NoMeters = Readonly<Record<never, MeterDefinition>>;

type CommonOptions = {
  /** Allowances, earliest source first. Both display and enforcement read these. */
  allowances?: Sources<AllowanceSource>;
  /** The allowance for a key no source sets. Defaults to `{ cap: 0, source: "unset" }`. */
  fallback?: Allowance;
  /** Overrides the database clock for meter mutations and availability. */
  clock?: Clock;
};

export type LimitsOptions<Meters extends MeterDefinitions> = CommonOptions &
  ({ store: LimitsStore; meters: Meters } | { store?: undefined; meters?: undefined });

/** A fresh admission returns `held`; only that result authorizes dispatching work. */
export type ReserveResult =
  | { status: "held"; key: string }
  | { status: "duplicate"; key: string; state: "held" | "settled" | "released" | "expired" };

/** A charge is settled when it is recorded, so a duplicate's state is always `settled`. */
export type RecordResult =
  | { status: "settled"; key: string }
  | { status: "duplicate"; key: string; state: "settled" };

/**
 * `expired` means the hold had lapsed: the actual usage is still recorded, flagged late, and
 * counts against the reservation's window.
 */
export type SettleResult =
  | { status: "settled" }
  | { status: "expired"; recorded: true }
  | { status: "already_settled"; late: boolean }
  | { status: "already_released" };

export type ReleaseResult = { status: "released" | "already_released" | "already_settled" };

/** A display snapshot. The mutation checks capacity again. */
export type Availability = {
  scope: "tenant";
  cap: number | null;
  source: string;
  used: number;
  /** `null` when the allowance is unlimited. */
  left: number | null;
  windowStart: string;
  resetsAt: string;
};

/** One tenant's meter. Request keys are unique per tenant and meter across windows. */
export interface MeterClient {
  availability(): Promise<Availability>;
  /** Holds `quantity` for `holdMs`; settle or release it later. */
  reserve(input: { key: string; quantity: number; holdMs: number }): Promise<ReserveResult>;
  /** Charges a known quantity immediately. */
  record(input: { key: string; quantity: number }): Promise<RecordResult>;
  /** Settles a reservation with the actual quantity, which may exceed the reserved one. */
  settle(input: { key: string; quantity: number }): Promise<SettleResult>;
  /** Releases a held reservation. A released key stays released. */
  release(input: { key: string }): Promise<ReleaseResult>;
}

/** Limits for one authenticated tenant. */
export interface LimitsClient<MeterName extends string = string> {
  readonly tenantId: string;
  allowance(key: string): Promise<Allowance>;
  meter(name: MeterName): MeterClient;
}

export interface LimitsService<MeterName extends string = string> {
  forTenant(tenantId: string): LimitsClient<MeterName>;
  /** The same service with its store and sources bound to a host transaction. */
  inTransaction(tx: SqlExecutor): LimitsService<MeterName>;
}

const unsetAllowance: Allowance = { cap: 0, source: "unset" };

// Drivers send a Date as an ISO string. Outside 0001-01-01T00:00:00.000Z to
// 9999-12-31T23:59:59.999Z that string takes a sign or an expanded year that PostgreSQL cannot
// parse, so instants bound for SQL stay in this range.
const firstStorableTime = -62_135_596_800_000;
const lastStorableTime = 253_402_300_799_999;

function isStorable(time: number): boolean {
  return time >= firstStorableTime && time <= lastStorableTime;
}

/** Holds stop counting against capacity at their expiry instant. */
function isExpired(entry: LedgerEntry, at: Date): boolean {
  return entry.expiresAt.getTime() <= at.getTime();
}

function readPeriod(window: UsageWindow, at: Date): UsagePeriod {
  // A copy, so a window that rounds its argument in place cannot move the sampled time.
  const period = window(new Date(at.getTime()));
  const start = period?.start?.getTime?.();
  const end = period?.end?.getTime?.();
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !(start <= at.getTime() && at.getTime() < end)
  ) {
    throw invalidInput("window", "period_excludes_instant");
  }
  // The end is exclusive, so a period may run to the first instant of year 10000.
  if (!isStorable(start) || !isStorable(end - 1)) {
    throw invalidInput("window", "period_out_of_range");
  }
  return { start: new Date(start), end: new Date(end) };
}

function assertKey(value: unknown, path: string): asserts value is string {
  assertId(value, path, invalidId);
}

async function sources<Source>(list: Sources<Source>, context: SourceContext) {
  return typeof list === "function" ? list(context) : list;
}

/**
 * Each meter enforces its namesake allowance on the store's ledger.
 */
export function createLimits<const Meters extends MeterDefinitions = NoMeters>(
  options: LimitsOptions<Meters>,
): LimitsService<keyof Meters & string> {
  const { allowances = [], fallback = unsetAllowance, clock } = options;
  if (fallback.cap !== null) assertQuantity(fallback.cap, 0, "fallback.cap");
  const meters: MeterDefinitions = options.meters ?? {};
  for (const [name, definition] of Object.entries(meters)) {
    assertKey(name, "meters");
    if (typeof definition?.window !== "function") {
      throw invalidInput(`meters.${name}.window`, "not_function");
    }
  }

  function bind(store: LimitsStore | undefined, tx: SqlExecutor | null) {
    const service: LimitsService<keyof Meters & string> = {
      forTenant(tenantId) {
        assertKey(tenantId, "tenantId");
        const allowance = async (key: string, executor: SqlExecutor | null) =>
          resolveAllowance(key, await sources(allowances, { tenantId, key, executor }), fallback);
        return {
          tenantId,
          allowance(key) {
            assertKey(key, "key");
            return allowance(key, tx);
          },
          meter(name) {
            const definition = Object.hasOwn(meters, name) ? meters[name] : undefined;
            if (!definition || !store) throw invalidInput("meter", "unknown_meter");
            return meterClient(store, { tenantId, meter: name }, definition.window, allowance);
          },
        };
      },
      inTransaction(next) {
        return bind(store?.inTransaction(next), next);
      },
    };
    return service;
  }

  function meterClient(
    store: LimitsStore,
    scope: MeterScope,
    window: UsageWindow,
    allowance: (key: string, executor: SqlExecutor | null) => Promise<Allowance>,
  ): MeterClient {
    async function now(ledger: LedgerReader): Promise<Date> {
      if (!clock) return ledger.now();
      const at = clock.now();
      if (!isStorable(at.getTime())) throw invalidInput("clock", "out_of_range");
      return at;
    }

    async function capacity(ledger: LedgerReader, at: Date, period: UsagePeriod) {
      const { cap, source } = await allowance(scope.meter, ledger.executor);
      const used = await ledger.used(period.start, at);
      return { scope: "tenant" as const, cap, source, used };
    }

    /** Replaying a request key is idempotent only for the same request. */
    function replay(
      entry: LedgerEntry,
      kind: LedgerEntry["kind"],
      quantity: number,
      at: Date,
    ): LedgerEntry["state"] | "expired" {
      if (entry.kind !== kind || entry.reserved !== quantity) {
        throw new LimitsError("KEY_CONFLICT", "The request key belongs to a different request.", {
          details: { reason: "different_request" },
        });
      }
      return entry.state === "held" && isExpired(entry, at) ? "expired" : entry.state;
    }

    async function admit(key: string, quantity: number, holdMs: number | null) {
      const kind = holdMs === null ? "charge" : "reservation";
      return store.mutate(scope, async (ledger) => {
        const at = await now(ledger);
        const previous = await ledger.entry(key);
        if (previous) {
          return { duplicate: true as const, state: replay(previous, kind, quantity, at) };
        }

        const period = readPeriod(window, at);
        const expiresAt = at.getTime() + (holdMs ?? 0);
        // The bound depends on the clock's instant, so it is checked here rather than with the
        // other input rules.
        if (expiresAt > lastStorableTime) throw invalidInput("holdMs", "expiry_out_of_range");
        await admitUsage({
          quantity,
          read: async () => [await capacity(ledger, at, period)],
          commit: () =>
            ledger.insert({
              key,
              kind,
              windowStart: period.start,
              expiresAt: new Date(expiresAt),
              quantity,
            }),
        });
        return { duplicate: false as const };
      });
    }

    return {
      async availability() {
        return store.read(scope, async (ledger) => {
          const at = await now(ledger);
          const period = readPeriod(window, at);
          const current = await capacity(ledger, at, period);
          return {
            ...current,
            left: remaining(current)?.left ?? null,
            windowStart: period.start.toISOString(),
            resetsAt: period.end.toISOString(),
          };
        });
      },

      async reserve({ key, quantity, holdMs }) {
        assertKey(key, "key");
        assertLedgerQuantity(quantity, 1);
        if (!Number.isSafeInteger(holdMs) || holdMs <= 0) {
          throw invalidInput("holdMs", "not_positive_integer");
        }
        const admitted = await admit(key, quantity, holdMs);
        return admitted.duplicate
          ? { status: "duplicate", key, state: admitted.state }
          : { status: "held", key };
      },

      async record({ key, quantity }) {
        assertKey(key, "key");
        assertLedgerQuantity(quantity, 1);
        const admitted = await admit(key, quantity, null);
        // A charge row is created settled and never changes state.
        return admitted.duplicate
          ? { status: "duplicate", key, state: "settled" }
          : { status: "settled", key };
      },

      async settle({ key, quantity }) {
        assertKey(key, "key");
        assertLedgerQuantity(quantity, 0);
        return store.mutate(scope, async (ledger): Promise<SettleResult> => {
          const previous = await reservation(ledger, key);
          if (previous.state === "settled") {
            if (previous.actual === quantity) {
              return { status: "already_settled", late: previous.late };
            }
            throw new LimitsError(
              "KEY_CONFLICT",
              "The reservation settled with another quantity.",
              {
                details: { reason: "settled_quantity_differs" },
              },
            );
          }
          if (previous.state === "released") return { status: "already_released" };
          // D7: usage that happened is recorded even when the hold lapsed first.
          const late = isExpired(previous, await now(ledger));
          await ledger.settle(key, quantity, late);
          return late ? { status: "expired", recorded: true } : { status: "settled" };
        });
      },

      async release({ key }) {
        assertKey(key, "key");
        return store.mutate(scope, async (ledger): Promise<ReleaseResult> => {
          const previous = await reservation(ledger, key);
          if (previous.state === "settled") return { status: "already_settled" };
          if (previous.state === "released") return { status: "already_released" };
          await ledger.release(key);
          return { status: "released" };
        });
      },
    };
  }

  return bind(options.store, null);
}

async function reservation(ledger: LedgerReader, key: string): Promise<LedgerEntry> {
  const entry = await ledger.entry(key);
  if (!entry || entry.kind !== "reservation") {
    throw new LimitsError("NOT_FOUND", "No reservation exists for the request key.");
  }
  return entry;
}

/** The reference ledger stores quantities in PostgreSQL integer columns. */
const maxLedgerQuantity = 2_147_483_647;

function assertLedgerQuantity(quantity: number, minimum: 0 | 1): void {
  assertQuantity(quantity, minimum);
  if (quantity > maxLedgerQuantity) throw invalidInput("quantity", "exceeds_ledger_range");
}
