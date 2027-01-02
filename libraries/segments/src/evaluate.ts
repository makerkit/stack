import { assertId, StackError, createErrorGuard, type ErrorGuard } from "@makerkit/stack-kit";
import {
  nextCalendarChange,
  numericAggregate,
  compilePredicate,
  type Group,
  type PredicateOptions,
} from "@makerkit/views";
import { sameEventRevision, type BusinessEvent } from "@makerkit/events";

export type SegmentsErrorCode = "INVALID_INPUT" | "STALE_SOURCE" | "LIMIT" | "INCOMPLETE";
export class SegmentsError extends StackError<SegmentsErrorCode> {
  override readonly name = "SegmentsError";
}
export const isSegmentsError: ErrorGuard<SegmentsError> =
  createErrorGuard<SegmentsError>("SegmentsError");
export function refuse(code: SegmentsErrorCode = "INVALID_INPUT"): never {
  throw new SegmentsError(code, "Segment evaluation refused.");
}

export type Activity = { withinMs: number; accept?: (event: BusinessEvent) => boolean } & (
  | { sequence: readonly string[] }
  | {
      type: string;
      measure: "count" | "sum" | "min" | "max" | "avg";
      value?: (event: BusinessEvent) => number | null;
      distinct?: (event: BusinessEvent) => string | null;
      operator: "gt" | "gte" | "lt" | "lte" | "eq" | "neq";
      threshold: string;
    }
);
export interface Candidate<Row> {
  tenantId: string;
  subjectId: string;
  record: Row;
  /** Supply the complete authorized slice of activity for this subject. */
  events: readonly BusinessEvent[];
  truncated?: boolean;
}
export interface SegmentOptions<Row> {
  tenantId: string;
  id: string;
  revision: number;
  /** Omit dynamic to use only the static inclusion list. */
  dynamic?: {
    where?: Group;
    fields?: PredicateOptions<Row>["fields"];
    activity?: readonly Activity[];
    match?: "all" | "any";
    /** Pass an authorized relationship predicate or a computed host fact. */
    related?: (row: Row) => boolean;
    /** Schedule the next calendar boundary for date or relationship rules. */
    nextChange?: (row: Row, at: Date) => Date | null;
  };
  include?: readonly string[];
  exclude?: readonly string[];
  maxEvents?: number;
  zone?: string;
}
export type Evaluation = {
  member: boolean;
  reason: "excluded" | "included" | "matched" | "miss";
  nextCheck: Date | null;
};
export interface Segment<Row> {
  readonly tenantId: string;
  readonly id: string;
  readonly revision: number;
  evaluate: (candidate: Candidate<Row>, at: Date) => Evaluation;
}
function id(value: string) {
  assertId(value, "segment", () => refuse());
}
function limit(n: number, max: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > max) refuse("LIMIT");
  return n;
}
function time(at: Date) {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) refuse();
  return at.getTime();
}
function ids(input: readonly string[] = []) {
  if (!Array.isArray(input) || input.length > 1000000) refuse("LIMIT");
  for (const key of input) id(key);
  return new Set(input);
}
function sync<T>(value: T): T {
  if (value && typeof value === "object" && "then" in value && typeof value.then === "function") {
    void Promise.resolve(value).catch(() => undefined);
    refuse();
  }
  return value;
}
function yes(raw: unknown) {
  if (raw instanceof Promise) void raw.catch(() => undefined);
  if (typeof raw !== "boolean") return refuse();
  return raw;
}
function activity(input: Activity) {
  if (!input || typeof input !== "object" || Array.isArray(input)) refuse();
  const ordered = Object.hasOwn(input, "sequence");
  const keys = [
    "withinMs",
    "accept",
    ...(ordered ? ["sequence"] : ["measure", "value", "operator", "type", "threshold", "distinct"]),
  ];
  if (
    Object.keys(input).some((k) => !keys.includes(k)) ||
    !Object.hasOwn(input, "withinMs") ||
    (input.accept !== undefined && typeof input.accept !== "function")
  )
    refuse();
  if ("sequence" in input) {
    if (
      !ordered ||
      !Array.isArray(input.sequence) ||
      input.sequence.length > 16 ||
      "measure" in input
    )
      refuse();
  } else {
    if (
      !["measure", "operator", "type", "threshold"].every((k) => Object.hasOwn(input, k)) ||
      !["lt", "lte", "eq", "gt", "gte", "neq"].includes(input.operator) ||
      (input.distinct !== undefined && typeof input.distinct !== "function") ||
      (input.measure === "count" ? input.value !== undefined : typeof input.value !== "function")
    )
      refuse();
  }
  const window = limit(input.withinMs, 3660 * 86400000);
  const filter = input.accept;
  const sequence = "sequence" in input ? [...input.sequence] : [input.type];
  if (!sequence.length || sequence.length > 16) refuse();
  for (const item of sequence) id(item);
  const types = new Set(sequence);
  const bind = "measure" in input ? { ...input } : null;
  if (
    bind &&
    (!["count", "sum", "avg", "min", "max"].includes(bind.measure) ||
      (bind.measure !== "count" && !bind.value))
  )
    refuse();
  const aggregate = () =>
    bind ? numericAggregate(bind.measure, bind.operator, [bind.threshold]) : null;
  aggregate();
  return (events: BusinessEvent[], at: number, due: (tick: number) => void) => {
    const seen = new Set<string>();
    const result = aggregate();
    let index = 0;
    for (const event of events) {
      const instant = event.occurredAt.getTime();
      if (!types.has(event.type) || instant <= at - window) continue;
      if (instant > at) {
        due(instant);
        continue;
      }
      if (filter && !yes(filter(event))) continue;
      due(instant + window);
      if (!bind) {
        if (event.type === sequence[index]) index++;
        continue;
      }
      if (bind.distinct) {
        const key = sync(bind.distinct(event));
        if (key === null) continue;
        id(key);
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const value = bind.measure === "count" ? 1 : sync(bind.value!(event));
      result!.add(value);
    }
    return result ? result.matches() : index === sequence.length;
  };
}

/** Evaluate the latest source revision once per subject. Source versions, not arrival order, win. */
export function compileSegment<Row>(options: SegmentOptions<Row>): Segment<Row> {
  const { tenantId, id: segmentId, revision, zone = "UTC" } = options;
  id(tenantId);
  id(segmentId);
  limit(revision, Number.MAX_SAFE_INTEGER);
  const max = limit(options.maxEvents ?? 10000, 100000);
  const include = ids(options.include),
    exclude = ids(options.exclude);
  const dynamic = options.dynamic;
  const match = dynamic?.match ?? "all";
  if (match !== "all" && match !== "any") refuse();
  const rules = dynamic?.activity ?? [];
  if (!Array.isArray(rules) || rules.length > 32) refuse("LIMIT");
  const activities = Array.from(rules, activity);
  const group = dynamic?.where ? structuredClone(dynamic.where) : undefined;
  const related = dynamic?.related;
  const nextChange = dynamic?.nextChange;
  if (dynamic && !group && !activities.length && !related) refuse();
  if (related !== undefined && typeof related !== "function") refuse();
  if (nextChange !== undefined && typeof nextChange !== "function") refuse();
  const fields = Object.fromEntries(
    Object.entries(dynamic?.fields ?? {}).map(([name, f]) => [
      name,
      {
        ...f,
        ...(f.values ? { values: [...f.values] } : {}),
        ...(f.operators ? { operators: [...f.operators] } : {}),
        ...(f.periods ? { periods: { ...f.periods } } : {}),
      },
    ]),
  );
  const zones = new Set<string>();
  function calendars(g: Group) {
    for (const rule of g.rules) {
      if ("rules" in rule) calendars(rule);
      else if (rule.operator === "during") zones.add(fields[rule.field]?.zone ?? zone);
    }
  }
  let predicate = group
    ? compilePredicate<Row>(group, { fields, zone, now: new Date(0) })
    : undefined;
  if (group) calendars(group);
  let boundAt = NaN,
    wakeAt = Infinity;

  function evaluate(
    { subjectId, tenantId: owner, record, events, truncated }: Candidate<Row>,
    now: Date,
  ): Evaluation {
    id(subjectId);
    const at = time(now);
    if (owner !== tenantId) refuse();
    if (exclude.has(subjectId)) return { member: false, reason: "excluded", nextCheck: null };
    if (include.has(subjectId)) return { member: true, reason: "included", nextCheck: null };
    if (!dynamic) return { member: false, reason: "miss", nextCheck: null };
    if (truncated) refuse("INCOMPLETE");
    if (!Array.isArray(events) || events.length > max) refuse("LIMIT");
    const latest = new Map<string, BusinessEvent>();
    const seen = new Map<string, BusinessEvent>();
    let due = Infinity;
    function schedule(tick: number) {
      if (tick <= at || !Number.isFinite(new Date(tick).getTime())) refuse();
      due = Math.min(due, tick);
    }
    for (const event of events) {
      if (event.tenantId !== tenantId || event.subjectId !== subjectId) refuse();
      id(event.source);
      id(event.eventId);
      time(event.occurredAt);
      limit(event.revision, Number.MAX_SAFE_INTEGER);
      const ingested = time(event.ingestedAt);
      if (ingested > at) {
        schedule(ingested);
        continue;
      }
      const key = JSON.stringify([event.source, event.eventId]);
      const identity = JSON.stringify([event.source, event.eventId, event.revision]);
      const duplicate = seen.get(identity);
      if (duplicate) {
        let matches: boolean;
        try {
          matches = sameEventRevision(duplicate, event);
        } catch {
          return refuse();
        }
        if (!matches) refuse();
      }
      seen.set(identity, event);
      const prior = latest.get(key);
      if (!prior || prior.revision < event.revision) latest.set(key, event);
    }
    const sorted = [...latest]
      .sort(
        ([ka, a], [kb, b]) => a.occurredAt.getTime() - b.occurredAt.getTime() || (ka < kb ? -1 : 1),
      )
      .map(([, item]) => item);
    const tests = activities.map((fn) => fn(sorted, at, schedule));
    if (group && predicate) {
      if (zones.size && boundAt !== at) {
        const next = compilePredicate<Row>(group, { fields, zone, now });
        const wake = Math.min(...[...zones].map((name) => nextCalendarChange(now, name).getTime()));
        predicate = next;
        wakeAt = wake;
        boundAt = at;
      }
      if (Number.isFinite(wakeAt)) schedule(wakeAt);
      tests.push(predicate(record));
    }
    if (related) tests.push(yes(related(record)));
    if (nextChange) {
      const next = sync(nextChange(record, new Date(at)));
      if (next !== null) schedule(time(next));
    }
    const member = match === "all" ? tests.every(Boolean) : tests.some(Boolean);
    return {
      member,
      reason: member ? "matched" : "miss",
      nextCheck: Number.isFinite(due) ? new Date(due) : null,
    };
  }
  return Object.freeze({ tenantId, id: segmentId, revision, evaluate });
}

export interface Membership {
  tenantId: string;
  segmentId: string;
  revision: number;
  subjectId: string;
  member: boolean;
  generation: number;
  sourceVersion: number;
  checkedAt: Date;
  nextCheck: Date | null;
}
export type Change = Membership & { transition: "entered" | "exited"; key: string };
export function updateMembership<Row>(
  segment: Segment<Row>,
  candidate: Candidate<Row>,
  params: {
    previous: Membership | null;
    sourceVersion: number;
    at: Date;
    mode: "live" | "rebuild";
    reentry?: "once" | "repeat";
  },
): { next: Membership; change: Change | null; expired?: Change } {
  const { previous: p, sourceVersion, at, mode, reentry = "once" } = params;
  limit(sourceVersion, Number.MAX_SAFE_INTEGER);
  if (!["once", "repeat"].includes(reentry) || !["live", "rebuild"].includes(mode)) refuse();
  const { tenantId, id: segmentId, revision } = segment;
  const { subjectId } = candidate;
  if (
    p &&
    (p.tenantId !== tenantId ||
      p.subjectId !== subjectId ||
      p.segmentId !== segmentId ||
      p.revision !== revision ||
      p.sourceVersion > sourceVersion ||
      time(at) < time(p.checkedAt))
  )
    refuse("STALE_SOURCE");
  const { member, nextCheck } = segment.evaluate(candidate, at);
  // If an expiry worker ran late, don't let a later event revive an old workflow.
  // Use the retained as-of history to account for a missed exit before re-entry.
  if (p?.member && member && mode === "live") {
    let cursor = p.nextCheck;
    let remaining = Math.min(32, Math.floor(1_000_000 / Math.max(1, candidate.events.length)));
    while (cursor && time(cursor) < time(at)) {
      if (remaining-- <= 0) refuse("INCOMPLETE");
      const boundary = segment.evaluate(candidate, cursor);
      if (!boundary.member) {
        const gap = updateMembership(segment, candidate, { ...params, at: cursor });
        if (gap.next.member) refuse();
        const resumed = updateMembership(segment, candidate, { ...params, previous: gap.next });
        return gap.change ? { ...resumed, expired: gap.change } : resumed;
      }
      if (boundary.nextCheck && time(boundary.nextCheck) <= time(cursor)) refuse();
      cursor = boundary.nextCheck;
    }
  }
  const entered = member && !p?.member;
  const generation = (p?.generation ?? 0) + Number(entered);
  const next = {
    tenantId,
    segmentId,
    revision,
    subjectId,
    member,
    generation,
    sourceVersion,
    checkedAt: new Date(at),
    nextCheck,
  };
  const exited = !member && p?.member === true;
  if (mode !== "live" || (!entered && !exited) || (entered && generation > 1 && reentry === "once"))
    return { next, change: null };
  const transition = entered ? "entered" : "exited";
  const key = JSON.stringify([tenantId, segmentId, revision, subjectId, generation, transition]);
  return { next, change: { ...next, transition, key } };
}

/** The caller supplies a short, durable idempotency key for this membership change. */
export function workflowTrigger(change: Change, key: string) {
  id(key);
  return {
    key,
    type: "segment." + change.transition,
    version: 1,
    sourceId: change.subjectId,
    eventTime: change.checkedAt.toISOString(),
    input: {
      segmentId: change.segmentId,
      subjectId: change.subjectId,
      segmentRevision: change.revision,
      generation: change.generation,
    },
  };
}

/** Recheck the live record and authorization inside the delayed action transaction. */
export function mayRun<Row>(
  entry: Change,
  current: Membership,
  segment: Segment<Row>,
  candidate: Candidate<Row>,
  now: Date,
  allowed: boolean,
) {
  return (
    allowed === true &&
    entry.transition === "entered" &&
    current.member &&
    entry.tenantId === current.tenantId &&
    segment.tenantId === entry.tenantId &&
    current.segmentId === entry.segmentId &&
    entry.segmentId === segment.id &&
    current.subjectId === candidate.subjectId &&
    current.subjectId === entry.subjectId &&
    entry.revision === current.revision &&
    current.revision === segment.revision &&
    entry.generation === current.generation &&
    (current.nextCheck === null || time(now) < time(current.nextCheck)) &&
    time(now) >= time(current.checkedAt) &&
    segment.evaluate(candidate, now).member
  );
}

/** For one complete reviewed audience. Large sources can stream their authorized rows in pages. */
export function preview<Row>(segment: Segment<Row>, rows: Iterable<Candidate<Row>>, at: Date) {
  const instant = new Date(time(at));
  const seen = new Set<string>();
  const recipients: { recipientId: string }[] = [];
  const counts = { included: 0, excluded: 0, matched: 0, miss: 0 };
  for (const row of rows) {
    if (seen.has(row.subjectId)) refuse();
    if (seen.size >= 1000000) refuse("LIMIT");
    seen.add(row.subjectId);
    const result = segment.evaluate(row, instant);
    counts[result.reason]++;
    if (result.member) recipients.push(Object.freeze({ recipientId: row.subjectId }));
  }
  return Object.freeze({
    tenantId: segment.tenantId,
    segmentId: segment.id,
    revision: segment.revision,
    at: instant.toISOString(),
    counts: Object.freeze(counts),
    recipients: Object.freeze(recipients),
  });
}
