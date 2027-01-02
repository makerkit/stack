import { beforeAll, describe, expect, test } from "vite-plus/test";
import { createTestEvents } from "@makerkit/events/testing";
import type { BusinessEvent } from "@makerkit/events";
import type { JsonObject } from "@makerkit/stack-kit";
import { createAnalytics, type AttributionPolicy } from "@makerkit/analytics";

const day = 86_400_000;
const start = Date.UTC(2026, 2, 7);
const at = (offset: number) => new Date(start + offset);
const bounds = {
  tenantId: "workspace",
  from: at(0),
  to: at(day * 4),
  asOf: at(day * 5),
  policyVersion: "marketing-v1",
};
function event(
  type: string,
  eventId: string,
  offset: number,
  data: JsonObject = {},
  subjectId = "contact",
): BusinessEvent {
  return {
    tenantId: "workspace",
    subjectId,
    source: "app",
    eventId,
    type,
    version: 1,
    mode: "live",
    revision: 1,
    occurredAt: at(offset),
    ingestedAt: at(offset),
    data,
  };
}
const policy: AttributionPolicy = {
  conversion: "converted",
  conversionId: (e) => (typeof e.data.orderId === "string" ? e.data.orderId : e.eventId),
  model: "last",
  touches: [
    { type: "open", channel: "email", kind: "open", windowMs: 500 },
    { type: "click", channel: "email", kind: "click", windowMs: 1000 },
    { type: "trial", channel: "app", kind: "interaction", windowMs: 2000 },
  ],
};

test("credit uses one business conversion, independent channel windows and explicit automated interaction controls", () => {
  const events = [
    event("trial", "trial", -800),
    event("open", "expired", -401),
    event("click", "valid", -100),
    event("open", "machine", 5, { machine: true }),
    event("click", "robot", 20, { bot: true }),
    event("click", "proxy", 40, { origin: "scanner" }),
    event("click", "same-time", 100),
    event("converted", "purchase", 100, { orderId: "order" }),
    event("converted", "retry", 101, { orderId: "order" }),
    event("converted", "orphan", 102, {}, "other"),
  ];
  const report = createAnalytics({ ...bounds, events: events.toReversed() });
  const filter = { ...policy, isBotClick: (e: BusinessEvent) => e.data.origin === "scanner" };
  const result = report.attribute(filter);
  expect(result).toMatchObject({
    conversions: 2,
    attributed: 1,
    excludedInteractions: 3,
    incompleteLookback: false,
  });
  expect(result.credits[0]?.touch?.eventId).toBe("valid");
  expect(result.credits[1]?.touch).toBeNull();
  expect(report.attribute({ ...filter, model: "first" }).credits[0]?.touch?.eventId).toBe("trial");
  expect(report.attribute({ ...filter, includeAutomated: true }).credits[0]?.touch?.eventId).toBe(
    "proxy",
  );
  expect(report.attribute(policy).credits[0]?.touch?.eventId).toBe("proxy");
  expect(
    createAnalytics({ ...bounds, events, retainedFrom: at(0) }).attribute(filter),
  ).toMatchObject({ attributed: 0, incompleteLookback: true });
  events[2]!.occurredAt.setTime(0);
  result.credits[0]!.touch!.occurredAt.setTime(0);
  expect(report.attribute(filter).credits[0]?.touch?.occurredAt).toEqual(at(-100));
});

test("custom channel selectors and machine predicates cannot multiply credit", () => {
  const events = [event("open", "one", 50, { via: "bot" }), event("converted", "two", 100)];
  const report = createAnalytics({ ...bounds, events });
  expect(
    report.attribute({ ...policy, isMachineOpen: (e) => e.data.via === "bot" }).attributed,
  ).toBe(0);
  const touch = policy.touches[0]!;
  expect(() => report.attribute({ ...policy, touches: [touch, touch] })).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
  expect(
    report.attribute({
      ...policy,
      touches: [
        { ...touch, when: () => false },
        { ...touch, channel: "web" },
      ],
    }).credits[0]?.channel,
  ).toBe("web");
});

describe("real Events replay", () => {
  const open = () =>
    createTestEvents({
      definitions: { converted: { 1: (value: JsonObject) => value } },
    });
  let db: Awaited<ReturnType<typeof open>>;

  // WASM startup and schema migration belong to the database setup budget.
  beforeAll(async () => {
    db = await open();
    return () => db.close();
  });

  test("reproduces a prior cutoff and late correction removes a conversion from its original period", async () => {
    const client = db.events.forTenant("workspace");
    db.clock.set(at(0));
    const conversion = {
      ...event("converted", "payment", 10),
      type: "converted",
      version: 1,
    } as const;
    await client.ingest([conversion], { mode: "backfill" });
    db.clock.set(at(6 * day));
    await client.correct({ ...conversion, occurredAt: at(5 * day), expectedRevision: 1 });
    const { items } = await client.replay();
    const earlier = createAnalytics({ ...bounds, events: [...items, ...items].toReversed() });
    const later = createAnalytics({ ...bounds, asOf: at(7 * day), events: items });
    expect(earlier.attribute(policy).conversions).toBe(1);
    expect(earlier.manifest().revisions).toEqual([
      { source: "app", eventId: "payment", revision: 1 },
    ]);
    expect(later.attribute(policy).conversions).toBe(0);
  });
});

test("tenant mismatches, conflicting source rows and reassigning a purchase across people are refused", () => {
  const payment = event("converted", "order", 10, { orderId: "shared" });
  expect(() =>
    createAnalytics({ ...bounds, events: [{ ...payment, tenantId: "another" }] }),
  ).toThrow(expect.objectContaining({ code: "OUTSIDE_SCOPE" }));
  expect(() =>
    createAnalytics({ ...bounds, events: [payment, { ...payment, data: { orderId: "other" } }] }),
  ).toThrow(expect.objectContaining({ code: "EVENT_CONFLICT" }));
  const conflict = event("converted", "another", 12, { orderId: "shared" }, "someone");
  expect(() =>
    createAnalytics({ ...bounds, events: [payment, conflict] }).attribute(policy),
  ).toThrow(expect.objectContaining({ code: "CONVERSION_CONFLICT" }));
});

test("ordered trial funnel recovers on a later start after timeout and counts distinct subjects", () => {
  const activities = [
    event("trial", "1", 0),
    event("feature", "2", 10),
    event("converted", "3", 100),
    event("trial", "4", 120),
    event("feature", "5", 121),
    event("converted", "6", 122),
    event("converted", "7", 123),
    event("converted", "8", 120, {}, "second"),
    event("trial", "9", 130, {}, "second"),
    event("trial", "10", 0, {}, "third"),
    event("feature", "11", 99, {}, "third"),
    event("converted", "12", 100, {}, "third"),
  ];
  const report = createAnalytics({ ...bounds, events: activities.toReversed() });
  expect(report.funnel({ steps: ["trial", "feature", "converted"], windowMs: 100 })).toEqual({
    counts: [3, 2, 1],
    completed: 1,
  });
  expect(report.funnel({ steps: ["converted", "converted"], windowMs: 10 }).completed).toBe(1);
});

test("civil-day retention spans spring DST, counts one return per subject and hides immature buckets", () => {
  const hour = day / 24;
  const events = [
    event("trial", "one", 31 * hour), // March 7 at 23:00 Los Angeles time
    event("returned", "two", 32 * hour),
    event("returned", "three", 33 * hour),
    event("returned", "four", 55 * hour), // March 9 at local midnight, only 23 h after March 8 began
    event("trial", "five", 31 * hour, {}, "other"),
    event("trial", "old", -hour, {}, "old"),
    event("trial", "repeat", 31 * hour, {}, "old"),
  ];
  const report = createAnalytics({ ...bounds, events, to: at(79 * hour) });
  expect(
    report.cohorts({
      entry: "trial",
      returned: "returned",
      period: "day",
      periods: 4,
      timeZone: "America/Los_Angeles",
    }),
  ).toEqual([
    { start: "2026-03-07", size: 2, retained: [0, 1, 1, null], rates: [0, 0.5, 0.5, null] },
  ]);
  expect(
    report.cohorts({ entry: "trial", returned: "returned", period: "month", periods: 2 }),
  ).toMatchObject([{ start: "2026-03-01", size: 2, retained: [null, null] }]);
});

test("asynchronous host classifiers and conversion keys are refused without background errors", () => {
  const callback = async () => {
    throw new Error("host error");
  };
  const report = createAnalytics({
    ...bounds,
    events: [event("open", "touch", 1), event("converted", "conversion", 2)],
  });
  for (const bad of [{ conversionId: callback as never }, { isMachineOpen: callback as never }]) {
    expect(() => report.attribute({ ...policy, ...bad })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  }
});

test("a malformed cyclic duplicate cannot overflow comparison of event revisions", () => {
  const cycle: { child?: JsonObject } = {};
  cycle.child = cycle;
  const row = event("open", "cyclic", 1, cycle);
  expect(() => createAnalytics({ ...bounds, events: [row, row] })).toThrow(
    expect.objectContaining({ code: "INVALID_INPUT" }),
  );
});
