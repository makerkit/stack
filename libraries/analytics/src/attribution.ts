import type { BusinessEvent } from "@makerkit/events";
import {
  conversions,
  evaluate,
  id,
  int,
  invalid,
  object,
  type ConversionPolicy,
  type Snapshot,
} from "./snapshot.ts";

export type EventPredicate = (event: BusinessEvent) => boolean;
export type TouchPolicy = {
  type: string;
  channel: string;
  kind: "open" | "click" | "interaction";
  windowMs: number;
  when?: EventPredicate;
};

export type AttributionPolicy = ConversionPolicy & {
  touches: readonly TouchPolicy[];
  model: "first" | "last";
  isMachineOpen?: EventPredicate;
  isBotClick?: EventPredicate;
  includeAutomated?: boolean;
};

export type AttributionCredit = {
  conversion: BusinessEvent;
  touch: BusinessEvent | null;
  channel: string | null;
};

export type AttributionResult = {
  conversions: number;
  attributed: number;
  excludedInteractions: number;
  incompleteLookback: boolean;
  credits: AttributionCredit[];
};

function check(predicate: EventPredicate | undefined) {
  if (predicate !== undefined && typeof predicate !== "function")
    invalid("predicate", "not_function");
}

function matches(predicate: EventPredicate | undefined, event: BusinessEvent) {
  if (!predicate) return true;
  const eligible = evaluate(() => predicate(structuredClone(event)), "predicate");
  if (typeof eligible !== "boolean") invalid("predicate", "not_boolean");
  return eligible;
}

function excluded(policy: AttributionPolicy, touch: TouchPolicy, event: BusinessEvent) {
  if (policy.includeAutomated === true) return false;
  if (touch.kind === "open")
    return (
      event.data.machine === true || (policy.isMachineOpen && matches(policy.isMachineOpen, event))
    );
  if (touch.kind === "click")
    return event.data.bot === true || (policy.isBotClick && matches(policy.isBotClick, event));
  return false;
}

function lowerBound(rows: readonly BusinessEvent[], timestamp: number) {
  let low = 0,
    high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid]!.occurredAt.getTime() < timestamp) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function attribute(scope: Snapshot, policy: AttributionPolicy): AttributionResult {
  object(policy);
  if (policy.model !== "first" && policy.model !== "last") invalid("model", "unsupported");
  if (!Array.isArray(policy.touches)) invalid("touches", "not_array");
  int(policy.touches.length, "touches", 32);
  check(policy.isMachineOpen);
  check(policy.isBotClick);
  if (policy.includeAutomated !== undefined && typeof policy.includeAutomated !== "boolean")
    invalid("includeAutomated", "not_boolean");
  const byType = new Map<string, TouchPolicy[]>();
  let longest = 0;
  for (const touch of policy.touches) {
    object(touch, "touch");
    id(touch.type, "type");
    id(touch.channel, "channel");
    if (!["open", "click", "interaction"].includes(touch.kind)) invalid("kind", "unsupported");
    if (touch.type === policy.conversion) invalid("touch", "also_conversion");
    check(touch.when);
    longest = Math.max(longest, int(touch.windowMs, "windowMs"));
    const entries = byType.get(touch.type) ?? [];
    entries.push(touch);
    byType.set(touch.type, entries);
  }
  let excludedInteractions = 0;
  const history = new Map<string, Map<TouchPolicy, BusinessEvent[]>>();
  const order = new Map<BusinessEvent, number>();
  for (const [index, event] of scope.events.entries()) {
    const touches = byType.get(event.type);
    if (!touches) continue;
    let found = false;
    for (const touch of touches) {
      if (event.occurredAt.getTime() < scope.from - touch.windowMs || !matches(touch.when, event))
        continue;
      if (found) invalid("touches", "overlapping_channels");
      found = true;
      if (excluded(policy, touch, event)) {
        excludedInteractions++;
        continue;
      }
      const subject = history.get(event.subjectId) ?? new Map<TouchPolicy, BusinessEvent[]>();
      const rows = subject.get(touch) ?? [];
      rows.push(event);
      subject.set(touch, rows);
      history.set(event.subjectId, subject);
      order.set(event, index);
    }
  }
  const credits: AttributionCredit[] = [];
  let attributed = 0;
  const first = policy.model === "first";
  for (const conversion of conversions(scope, policy)) {
    const time = conversion.occurredAt.getTime();
    let winner: BusinessEvent | null = null;
    let channel: string | null = null;
    for (const [touch, rows] of history.get(conversion.subjectId) ?? []) {
      const earliest = time - touch.windowMs;
      const index = first ? lowerBound(rows, earliest) : lowerBound(rows, time) - 1;
      const candidate = rows[index];
      if (
        !candidate ||
        candidate.occurredAt.getTime() < earliest ||
        candidate.occurredAt.getTime() >= time
      )
        continue;
      if (winner) {
        const earlier = order.get(candidate)! < order.get(winner)!;
        if (earlier !== first) continue;
      }
      winner = candidate;
      channel = touch.channel;
    }
    if (winner) attributed++;
    credits.push({ conversion, touch: winner, channel });
  }
  return {
    conversions: credits.length,
    attributed,
    excludedInteractions,
    credits: structuredClone(credits),
    incompleteLookback: scope.retainedFrom !== null && scope.retainedFrom > scope.from - longest,
  };
}
