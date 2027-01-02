import { bucketStart } from "@makerkit/reporting";
import { id, int, invalid, object, type Snapshot } from "./snapshot.ts";

export type FunnelPolicy = { steps: readonly string[]; windowMs: number };
export type FunnelResult = { counts: number[]; completed: number };

export function funnel(scope: Snapshot, policy: FunnelPolicy): FunnelResult {
  object(policy);
  if (!Array.isArray(policy.steps) || policy.steps.length < 2) invalid("steps", "too_few");
  int(policy.steps.length, "steps", 32);
  for (const step of policy.steps) id(step, "step");
  const window = int(policy.windowMs, "windowMs");
  const states = new Map<string, number[]>();
  const counts = policy.steps.map(() => 0);
  // Each prefix stores the latest possible start. A later retry can still complete after
  // an earlier attempt has timed out. Descending iteration uses an event at most once.
  for (const event of scope.events) {
    const at = event.occurredAt.getTime();
    if (at < scope.from) continue;
    const starts = states.get(event.subjectId) ?? [];
    for (let i = policy.steps.length - 1; i >= 0; i--) {
      if (event.type !== policy.steps[i]) continue;
      const start = i === 0 ? at : starts[i - 1];
      if (start === undefined || at - start >= window) continue;
      if (starts[i] === undefined) counts[i] = counts[i]! + 1;
      starts[i] = start;
    }
    if (starts.length) states.set(event.subjectId, starts);
  }
  return { counts, completed: counts.at(-1)! };
}

export type CohortPolicy = {
  entry: string;
  returned: string;
  period: "day" | "week" | "month";
  periods: number;
  timeZone?: string;
};

export type CohortRow = {
  /** Local calendar label of the entry period. */
  start: string;
  size: number;
  /** Offset zero is the entry period. Incomplete periods are null. */
  retained: (number | null)[];
  rates: (number | null)[];
};

function formatter(timeZone: string) {
  if (typeof timeZone !== "string" || !timeZone) invalid("timeZone", "invalid");
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      calendar: "iso8601",
      numberingSystem: "latn",
    });
  } catch {
    invalid("timeZone", "invalid");
  }
}

function calendar(policy: CohortPolicy) {
  const format = formatter(policy.timeZone === undefined ? "UTC" : policy.timeZone);
  return (instant: Date) => {
    const parts = Object.fromEntries(format.formatToParts(instant).map((p) => [p.type, p.value]));
    const label = [parts.year!.padStart(4, "0"), parts.month, parts.day].join("-");
    // Use local civil dates as UTC labels. A 23 or 25 hour day advances exactly one bucket.
    const bucket = bucketStart({ bucket: policy.period, date: label });
    const day = bucket.getTime() / 86_400_000;
    let index = day;
    if (policy.period === "week") index = day / 7;
    if (policy.period === "month") index = bucket.getUTCFullYear() * 12 + bucket.getUTCMonth();
    return { day: bucket.toISOString().slice(0, 10), index };
  };
}

export function cohorts(scope: Snapshot, policy: CohortPolicy): CohortRow[] {
  object(policy);
  id(policy.entry, "entry");
  id(policy.returned, "returned");
  int(policy.periods, "periods", 120);
  if (!["day", "week", "month"].includes(policy.period)) invalid("period", "unsupported");
  const bucket = calendar(policy);
  const end = bucket(new Date(scope.to)).index;
  const entries = new Map<
    string,
    { row: CohortRow; index: number; last: number; at: number } | null
  >();
  const rows = new Map<string, CohortRow>();
  for (const event of scope.events) {
    const time = event.occurredAt.getTime();
    const entry = entries.get(event.subjectId);
    if (event.type === policy.entry && entry === undefined) {
      if (time < scope.from) {
        entries.set(event.subjectId, null);
        continue;
      }
      const { day, index } = bucket(event.occurredAt);
      let row = rows.get(day);
      if (!row) {
        if (rows.size === 5000) invalid("cohorts", "too_many_periods");
        const mature = Math.round(end - index);
        row = {
          start: day,
          size: 0,
          retained: Array.from({ length: policy.periods }, (_, i) => (i < mature ? 0 : null)),
          rates: [],
        };
        rows.set(day, row);
      }
      row.size++;
      entries.set(event.subjectId, { row, index, last: -1, at: time });
      continue;
    }
    if (!entry || event.type !== policy.returned || time <= entry.at) continue;
    const offset = Math.round(bucket(event.occurredAt).index - entry.index);
    const value = entry.row.retained[offset];
    if (value === null || value === undefined || entry.last === offset) continue;
    entry.row.retained[offset] = value + 1;
    entry.last = offset;
  }
  for (const row of rows.values()) {
    row.rates = row.retained.map((value) => (value === null ? null : value / row.size));
  }
  return [...rows.values()];
}
