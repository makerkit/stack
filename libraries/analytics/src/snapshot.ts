import { sameEventRevision, type BusinessEvent, type EventKey } from "@makerkit/events";
import { assertId, createErrorGuard, StackError } from "@makerkit/stack-kit";

export type AnalyticsErrorCode =
  | "INVALID_INPUT"
  | "EVENT_CONFLICT"
  | "CONVERSION_CONFLICT"
  | "OUTSIDE_SCOPE";
export class AnalyticsError extends StackError<AnalyticsErrorCode> {
  override readonly name = "AnalyticsError";
}
export const isAnalyticsError = createErrorGuard<AnalyticsError>("AnalyticsError");
export function invalid(path: string, reason: string): never {
  throw new AnalyticsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}
export function object(value: unknown, path = "input"): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "not_object");
}
export function id(value: unknown, path: string) {
  assertId(
    value,
    path,
    (issue) => new AnalyticsError("INVALID_INPUT", `Invalid ${path}.`, { details: { ...issue } }),
  );
  return value;
}
export function int(value: number, path: string, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) invalid(path, "out_of_range");
  return value;
}
export function time(value: Date, path: string) {
  if (
    !(value instanceof Date) ||
    !Number.isFinite(value.getTime()) ||
    value.getUTCFullYear() < 1 ||
    value.getUTCFullYear() > 9999
  )
    invalid(path, "invalid_date");
  return value.getTime();
}
export function compare(a: string, b: string) {
  return a < b ? -1 : Number(a > b);
}

export type AnalyticsOptions = {
  tenantId: string;
  /** Include all retained revisions and enough pre-window history to resolve lookback. */
  events: readonly BusinessEvent[];
  from: Date;
  to: Date;
  asOf: Date;
  policyVersion: string;
  /** Earliest available occurrence, for a left-truncated history. */
  retainedFrom?: Date;
};

export type AnalyticsManifest = {
  tenantId: string;
  policyVersion: string;
  from: Date;
  to: Date;
  asOf: Date;
  retainedFrom: Date | null;
  revisions: (EventKey & { revision: number })[];
};

export type Snapshot = {
  tenantId: string;
  events: BusinessEvent[];
  from: number;
  to: number;
  asOf: number;
  retainedFrom: number | null;
  policyVersion: string;
};

function conflict(): never {
  throw new AnalyticsError("EVENT_CONFLICT", "The same event key has incompatible revisions.");
}
export function snapshot(options: AnalyticsOptions): Snapshot {
  object(options);
  const tenantId = id(options.tenantId, "tenantId");
  const from = time(options.from, "from");
  const to = time(options.to, "to");
  const asOf = time(options.asOf, "asOf");
  const policyVersion = id(options.policyVersion, "policyVersion");
  const retainedFrom =
    options.retainedFrom === undefined ? null : time(options.retainedFrom, "retainedFrom");
  if (from >= to || asOf < to || (retainedFrom !== null && retainedFrom > from))
    invalid("range", "incomplete_range");
  if (!Array.isArray(options.events) || options.events.length > 250_000)
    invalid("events", "invalid_batch");
  const latest = new Map<string, BusinessEvent>();
  const seen = new Map<string, BusinessEvent>();
  for (const event of options.events) {
    object(event, "event");
    if (event.tenantId !== tenantId)
      throw new AnalyticsError("OUTSIDE_SCOPE", "The input contains an event from another scope.");
    const key = JSON.stringify([id(event.source, "source"), id(event.eventId, "eventId")]);
    id(event.subjectId, "subjectId");
    id(event.type, "type");
    int(event.version, "version");
    int(event.revision, "revision");
    time(event.occurredAt, "occurredAt");
    object(event.data, "data");
    if (
      !["live", "backfill", "correction"].includes(event.mode) ||
      (event.revision === 1) === (event.mode === "correction")
    )
      invalid("mode", "unexpected_revision");
    if (time(event.ingestedAt, "ingestedAt") > asOf) continue;
    const revisionKey = key + "/" + String(event.revision);
    const duplicate = seen.get(revisionKey);
    if (duplicate) {
      let same: boolean;
      try {
        same = sameEventRevision(duplicate, event);
      } catch {
        invalid("event", "invalid_revision");
      }
      if (!same) conflict();
    }
    seen.set(revisionKey, event);
    const prior = latest.get(key);
    if (prior && (prior.subjectId !== event.subjectId || prior.type !== event.type)) conflict();
    if (!prior || event.revision > prior.revision) latest.set(key, event);
  }
  // Resolve revisions before applying the occurrence window. A correction can move a
  // conversion out of a bucket and must not reveal the obsolete revision underneath.
  const events = [...latest.values()]
    .filter(
      (e) =>
        e.occurredAt.getTime() < to &&
        (retainedFrom === null || e.occurredAt.getTime() >= retainedFrom),
    )
    .sort(
      (a, b) =>
        a.occurredAt.getTime() - b.occurredAt.getTime() ||
        compare(a.source, b.source) ||
        compare(a.eventId, b.eventId),
    );
  return { tenantId, events: structuredClone(events), from, to, asOf, retainedFrom, policyVersion };
}

export function manifest(scope: Snapshot): AnalyticsManifest {
  const { tenantId, from, to, asOf, retainedFrom, policyVersion } = scope;
  return {
    tenantId,
    from: new Date(from),
    to: new Date(to),
    asOf: new Date(asOf),
    policyVersion,
    retainedFrom: retainedFrom === null ? null : new Date(retainedFrom),
    revisions: scope.events.map(({ source, eventId, revision }) => ({ source, eventId, revision })),
  };
}

export type ConversionPolicy = {
  conversion: string;
  /** Return one business conversion ID across sources. Defaults to the event source key. */
  conversionId?: (event: BusinessEvent) => string;
};

export function evaluate<T>(read: () => T, path: string): T {
  try {
    const result = read();
    if (
      result &&
      typeof result === "object" &&
      "then" in result &&
      typeof result.then === "function"
    ) {
      void Promise.resolve(result).catch(() => undefined);
    } else return result;
  } catch {
    // A classifier can throw provider metadata. Keep that out of expected errors.
  }
  invalid(path, "classifier_failed");
}

export function conversions(scope: Snapshot, policy: ConversionPolicy): BusinessEvent[] {
  id(policy.conversion, "conversion");
  if (policy.conversionId !== undefined && typeof policy.conversionId !== "function")
    invalid("conversionId", "not_function");
  const unique = new Map<string, BusinessEvent>();
  for (const event of scope.events) {
    if (event.type !== policy.conversion) continue;
    const key = policy.conversionId
      ? id(
          evaluate(() => policy.conversionId!(structuredClone(event)), "conversionId"),
          "conversionId",
        )
      : JSON.stringify([event.source, event.eventId]);
    const prior = unique.get(key);
    if (prior && prior.subjectId !== event.subjectId) {
      throw new AnalyticsError(
        "CONVERSION_CONFLICT",
        "A conversion ID belongs to different subjects.",
      );
    }
    if (!prior) unique.set(key, event);
  }
  return [...unique.values()].filter((event) => event.occurredAt.getTime() >= scope.from);
}
