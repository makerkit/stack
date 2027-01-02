import { decodeCursor, encodeCursor } from "@makerkit/stack-kit";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { count, id, instant, invalid, object, payload } from "./validation.ts";

export { EventsError, isEventsError, type EventsErrorCode } from "./validation.ts";

/** Parsers must return normalized JSON or throw. Keep old versions to read or retry old writes. */
export type EventDefinitions = Readonly<
  Record<string, Readonly<Record<number, (data: JsonObject) => JsonObject>>>
>;
export type EventKey = { source: string; eventId: string };
export type EventInput<D extends EventDefinitions = EventDefinitions> = EventKey & {
  subjectId: string;
  occurredAt: Date | string;
} & {
    [T in keyof D & string]: {
      [V in keyof D[T] & number]: { type: T; version: V; data: ReturnType<D[T][V]> };
    }[keyof D[T] & number];
  }[keyof D & string];

export type IngestionMode = "live" | "backfill";
export type BusinessEvent = EventKey & {
  tenantId: string;
  subjectId: string;
  occurredAt: Date;
  ingestedAt: Date;
  type: string;
  version: number;
  data: JsonObject;
  revision: number;
  mode: IngestionMode | "correction";
};

function canonicalRevision(event: BusinessEvent): string {
  object(event, "event");
  const { mode, occurredAt, ingestedAt } = event;
  const revision = count(event.revision, "revision");
  if (
    (revision === 1 ? mode !== "live" && mode !== "backfill" : mode !== "correction") ||
    !(occurredAt instanceof Date) ||
    !(ingestedAt instanceof Date)
  )
    throw invalid("event", "invalid_revision");
  // payload sorts every object and preserves array order, with the same budget as ingestion.
  return JSON.stringify([
    id(event.tenantId, "tenantId"),
    id(event.source, "source"),
    id(event.eventId, "eventId"),
    id(event.subjectId, "subjectId"),
    id(event.type, "type"),
    count(event.version, "version"),
    mode,
    revision,
    instant(occurredAt, "occurredAt").getTime(),
    instant(ingestedAt, "ingestedAt").getTime(),
    payload(event.data, "data"),
  ]);
}

/** Compare all fields of two retained revisions. Malformed revisions throw EventsError INVALID_INPUT. */
export function sameEventRevision(a: BusinessEvent, b: BusinessEvent): boolean {
  try {
    return canonicalRevision(a) === canonicalRevision(b);
  } catch {
    throw invalid("event", "invalid_revision");
  }
}

export type IngestionResult =
  | { status: "recorded" | "duplicate"; event: BusinessEvent }
  | { status: "retired"; event: null };

export type CorrectionResult =
  | { status: "corrected"; event: BusinessEvent }
  | { status: "stale" | "unavailable" };

export type EventWindow = {
  subjectId?: string;
  type?: string;
  /** Event time in [from, to). */
  from?: Date | string;
  to?: Date | string;
};

export type EventPage = { items: BusinessEvent[]; nextCursor: string | null };
export type PageRequest = { cursor?: string | null; limit?: number };
export type StoredEventInput = Omit<BusinessEvent, "revision" | "mode" | "ingestedAt"> & {
  ingestedAt: Date | null;
};
export type EventPosition = { time: Date; id: string };
export type ReplayPosition = { xid: string; id: string };
export type Retirement = { status: "done" | "retry"; removed: number };
export type RetirementScope = { subjectId: string } | { before: Date };
export type LiveEnqueue = (input: { tx: SqlExecutor; event: BusinessEvent }) => Promise<void>;

/**
 * Write methods are atomic. Append must deduplicate against the original revision, refuse
 * conflicting keys, respect retirement and enqueue only newly recorded live events in its tx.
 * Read methods return at most limit rows, strictly after the supplied position.
 */
export interface EventsStore {
  append(
    tenantId: string,
    events: readonly StoredEventInput[],
    mode: IngestionMode,
    enqueue?: LiveEnqueue,
  ): Promise<IngestionResult[]>;
  correct(event: StoredEventInput, expectedRevision: number): Promise<CorrectionResult>;
  list(
    tenantId: string,
    window: EventWindow,
    after: EventPosition | null,
    limit: number,
  ): Promise<{ event: BusinessEvent; id: string }[]>;
  replay(
    tenantId: string,
    after: ReplayPosition | null,
    limit: number,
  ): Promise<{ event: BusinessEvent; position: ReplayPosition }[]>;
  retire(tenantId: string, scope: RetirementScope, limit: number): Promise<Retirement>;
  inTransaction(tx: SqlExecutor): EventsStore;
}

export interface EventsClient<D extends EventDefinitions = EventDefinitions> {
  readonly tenantId: string;
  ingest(
    events: readonly EventInput<D>[],
    options: { mode: IngestionMode },
  ): Promise<IngestionResult[]>;
  correct(input: EventInput<D> & { expectedRevision: number }): Promise<CorrectionResult>;
  /** Latest revisions ordered by occurrence. Use replay for incremental projection updates. */
  list(input?: EventWindow & PageRequest): Promise<EventPage>;
  /** All retained revisions in stable publication order. Never enqueues live work. */
  replay(input?: PageRequest): Promise<EventPage>;
  expire(input: { before: Date | string; limit?: number }): Promise<Retirement>;
  eraseSubject(input: { subjectId: string; limit?: number }): Promise<Retirement>;
  inTransaction(tx: SqlExecutor): EventsClient<D>;
}

export interface EventsService<D extends EventDefinitions = EventDefinitions> {
  forTenant(tenantId: string): EventsClient<D>;
}

export type EventsOptions<D extends EventDefinitions> = {
  store: EventsStore;
  definitions: D;
  clock?: Clock;
  /** Enqueue durable work only, using the provided transaction. Throw to abort the batch. */
  enqueueLive?: LiveEnqueue;
};

function position(cursor: string | null | undefined, kind: "list" | "replay") {
  if (cursor === undefined || cursor === null) return null;
  const decoded = decodeCursor(cursor);
  const valid = (value: unknown): value is string =>
    typeof value === "string" &&
    /^[1-9]\d{0,18}$/.test(value) &&
    BigInt(value) <= 9_223_372_036_854_775_807n;
  if (
    decoded?.kind !== kind ||
    !valid(decoded.id) ||
    typeof decoded.at !== "string" ||
    (kind === "replay" && !valid(decoded.at))
  )
    throw invalid("cursor", "malformed");
  return { id: decoded.id, at: decoded.at };
}

function pageSize(limit?: number) {
  return limit === undefined ? 100 : count(limit, "limit", 500);
}

export function createEvents<const D extends EventDefinitions>(
  options: EventsOptions<D>,
): EventsService<D> {
  object(options, "options");
  const { store, definitions, clock, enqueueLive } = options;
  object(definitions, "definitions");
  const parsers = new Map<string, Map<number, (data: JsonObject) => JsonObject>>();
  for (const [type, versions] of Object.entries(definitions)) {
    id(type, "type");
    object(versions, "versions");
    const entries = new Map<number, (data: JsonObject) => JsonObject>();
    for (const [version, parse] of Object.entries(versions)) {
      if (String(Number(version)) !== version || typeof parse !== "function")
        throw invalid("definitions", "invalid_parser");
      entries.set(count(Number(version), "version"), parse);
    }
    if (!entries.size) throw invalid("versions", "empty");
    parsers.set(type, entries);
  }
  if (!parsers.size) throw invalid("definitions", "empty");
  if (enqueueLive !== undefined && typeof enqueueLive !== "function")
    throw invalid("enqueueLive", "not_function");

  function read(tenantId: string, input: EventInput<D>, ingestedAt: Date | null): StoredEventInput {
    object(input, "event");
    const type = id(input.type, "type");
    const version = count(input.version, "version");
    const parse = parsers.get(type)?.get(version);
    if (!parse) throw invalid("event", "unknown_version");
    const raw = payload(input.data, "data");
    let data: JsonObject;
    try {
      const result = parse(raw);
      if (
        result &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).catch(() => undefined);
        throw invalid("data", "async_parser");
      }
      data = payload(result, "data");
    } catch {
      throw invalid("data", "schema");
    }
    return {
      tenantId,
      source: id(input.source, "source"),
      eventId: id(input.eventId, "eventId"),
      subjectId: id(input.subjectId, "subjectId"),
      type,
      version,
      occurredAt: instant(input.occurredAt, "occurredAt"),
      ingestedAt,
      data,
    };
  }

  const now = () => (clock ? instant(clock.now(), "clock") : null);
  function bind(tenantId: string, bound: EventsStore): EventsClient<D> {
    return {
      tenantId,
      async ingest(inputs, config) {
        object(config, "options");
        const { mode } = config;
        if (mode !== "live" && mode !== "backfill") throw invalid("mode", "unsupported");
        if (!Array.isArray(inputs)) throw invalid("events", "not_array");
        count(inputs.length, "events", 250);
        const at = now();
        const events = Array.from(inputs, (input) => read(tenantId, input, at));
        return bound.append(tenantId, events, mode, mode === "live" ? enqueueLive : undefined);
      },
      async correct(input) {
        const event = read(tenantId, input, now());
        return bound.correct(
          event,
          count(input.expectedRevision, "expectedRevision", 2_147_483_646),
        );
      },
      async list(input = {}) {
        object(input, "query");
        const limit = pageSize(input.limit);
        const cursor = position(input.cursor, "list");
        const from = input.from === undefined ? undefined : instant(input.from, "from");
        const to = input.to === undefined ? undefined : instant(input.to, "to");
        if (from && to && from >= to) throw invalid("to", "not_after_from");
        const window: EventWindow = {
          ...(from && { from }),
          ...(to && { to }),
          ...(input.subjectId === undefined ? {} : { subjectId: id(input.subjectId, "subjectId") }),
          ...(input.type === undefined ? {} : { type: id(input.type, "type") }),
        };
        const rows = await bound.list(
          tenantId,
          window,
          cursor && { time: instant(cursor.at, "cursor"), id: cursor.id },
          limit + 1,
        );
        const items = rows.slice(0, limit).map((row) => row.event);
        const last = rows[limit - 1];
        return {
          items,
          nextCursor:
            rows.length > limit && last
              ? encodeCursor({ kind: "list", at: last.event.occurredAt.toISOString(), id: last.id })
              : null,
        };
      },
      async replay(input = {}) {
        object(input, "query");
        const limit = pageSize(input.limit);
        const cursor = position(input.cursor, "replay");
        const rows = await bound.replay(
          tenantId,
          cursor && { xid: cursor.at, id: cursor.id },
          limit,
        );
        const last = rows.at(-1)?.position;
        return {
          items: rows.map((row) => row.event),
          nextCursor: last
            ? encodeCursor({ kind: "replay", at: last.xid, id: last.id })
            : (input.cursor ?? null),
        };
      },
      async expire(input) {
        object(input, "expiry");
        return bound.retire(
          tenantId,
          { before: instant(input.before, "before") },
          pageSize(input.limit),
        );
      },
      async eraseSubject(input) {
        object(input, "erasure");
        return bound.retire(
          tenantId,
          { subjectId: id(input.subjectId, "subjectId") },
          pageSize(input.limit),
        );
      },
      inTransaction(tx) {
        return bind(tenantId, bound.inTransaction(tx));
      },
    };
  }
  return { forTenant: (tenantId) => bind(id(tenantId, "tenantId"), store) };
}
