import { createTestDatabase } from "@makerkit/stack-kit/testing";
import { migrate } from "@makerkit/stack-kit/sql";
import { type BusinessEvent } from "@makerkit/events";
import { type Trigger } from "@makerkit/workflows";
import { type CampaignReview } from "@makerkit/campaigns/postgres";
import { expect, test } from "vite-plus/test";
import {
  compileSegment,
  mayRun,
  migrations,
  postgresSegments,
  preview,
  SegmentsError,
  updateMembership,
  workflowTrigger,
  type Candidate,
  type Change,
} from "@makerkit/segments";

const now = new Date("2027-01-01T00:00:10Z");
const at = (ms: number) => new Date(now.getTime() + ms);
function event(eventId: string, type: string, ms: number): BusinessEvent {
  return {
    source: "demo",
    tenantId: "team",
    subjectId: "ada",
    eventId,
    occurredAt: at(ms),
    ingestedAt: now,
    version: 1,
    revision: 1,
    type,
    data: { issue: "5", amount: 4 },
    mode: "live",
  };
}
const source: Candidate<{ city: string }> = {
  subjectId: "ada",
  tenantId: "team",
  record: { city: "Rome" },
  events: [event("a", "open", -1000), event("b", "click", -400)],
};
const options = { tenantId: "team", id: "vip", revision: 1 };
const segment = compileSegment({
  ...options,
  dynamic: { activity: [{ sequence: ["open", "click"], withinMs: 2000 }] },
});
test("corrections, deduplication and exact rolling window boundaries drive eligibility", () => {
  expect(segment.evaluate(source, now)).toMatchObject({ member: true, nextCheck: at(1000) });
  expect(segment.evaluate(source, at(1000)).member).toBe(false);
  const correction = { ...event("a", "ignore", -1000), revision: 2, mode: "correction" as const };
  expect(segment.evaluate({ ...source, events: [correction, ...source.events] }, now).member).toBe(
    false,
  );
  expect(() => segment.evaluate({ ...source, tenantId: "other" }, now)).toThrow(SegmentsError);
  expect(() =>
    segment.evaluate({ ...source, events: [{ ...correction, subjectId: "else" }] }, now),
  ).toThrow();
  expect(() => segment.evaluate({ ...source, truncated: true }, now)).toThrow();
  const filtered = compileSegment<{ city: string }>({
    ...options,
    exclude: ["skip"],
    include: ["skip", "vip"],
    dynamic: {
      where: { match: "all", rules: [{ field: "city", operator: "eq", values: ["rome"] }] },
      fields: { city: { type: "text", read: (r) => r.city } },
      related: (r) => r.city.length > 1,
      activity: [
        {
          type: "open",
          measure: "sum",
          operator: "eq",
          threshold: "4",
          value: (e) => Number(e.data.amount),
          withinMs: 2000,
        },
        {
          type: "open",
          measure: "count",
          distinct: (e) => (typeof e.data.issue === "string" ? e.data.issue : null),
          operator: "eq",
          threshold: "1",
          withinMs: 2000,
        },
      ],
    },
  });
  const snapshot = preview(
    filtered,
    [
      { ...source, events: [...source.events, source.events[0]!] },
      { ...source, subjectId: "vip", events: [] },
      { ...source, subjectId: "skip", events: [] },
    ],
    now,
  );
  const recipients: CampaignReview["recipients"] = snapshot.recipients;
  expect(recipients).toEqual([{ recipientId: "ada" }, { recipientId: "vip" }]);
  expect(Object.isFrozen(recipients)).toBe(true);
});

test("membership commits with its trigger and expires without another event", async () => {
  const db = await createTestDatabase({ migrations });
  try {
    const { executor } = db;
    await migrate({ executor, migrations });
    let version = 1,
      candidate = source;
    const emitted: Change[] = [];
    let fail = true;
    const store = postgresSegments({
      executor,
      segment,
      load: async () => ({ candidate, sourceVersion: version }),
      enqueue: async (_tx, c) => {
        if (fail) throw new Error("unavailable");
        emitted.push(c);
      },
      reentry: "repeat",
    });
    expect(() => store.inTransaction(undefined as never)).toThrow(SegmentsError);
    await expect(store.refresh("ada", now, "live")).rejects.toThrow("unavailable");
    expect(await store.get("ada")).toBeNull();
    fail = false;
    await store.refresh("ada", now, "live");
    await store.refresh("ada", now, "live");
    const first = emitted[0]!;
    const trigger: Trigger = workflowTrigger(first, "transition-1");
    expect(trigger.type).toBe("segment.entered");
    expect(emitted).toHaveLength(1);
    const current = (await store.get("ada"))!;
    expect(mayRun(first, current, segment, source, now, true)).toBe(true);
    expect(mayRun(first, current, segment, source, now, false)).toBe(false);
    expect(mayRun(first, current, segment, source, at(1000), true)).toBe(false);
    expect((await store.freeze(now, 1)).recipients).toHaveLength(1);
    await expect(store.freeze(now, 2)).rejects.toThrow(SegmentsError);
    await expect(store.freeze(at(1000), 1)).rejects.toThrow(SegmentsError);
    expect(await store.due(at(1000))).toEqual(["ada"]);
    expect((await store.check("ada", at(1000))).consistent).toBe(false);
    const { next } = await store.refresh("ada", at(1000), "live");
    expect(next.member).toBe(false);
    version++;
    candidate = { ...source, events: [event("3", "open", 1001), event("4", "click", 1010)] };
    await store.refresh("ada", at(1010), "live");
    expect(emitted.map((e) => e.transition)).toEqual(["entered", "exited", "entered"]);
    expect(mayRun(first, (await store.get("ada"))!, segment, candidate, at(1010), true)).toBe(
      false,
    );
    expect((await store.rebuild(["ada"], at(1020))).members).toBe(1);
    expect(emitted).toHaveLength(3);
    version--;
    await expect(store.refresh("ada", at(1030), "live")).rejects.toThrow(SegmentsError);
  } finally {
    await db.close();
  }
});

test("rebuilds and once-only re-entry never opt recipients back into a flow", () => {
  const old = updateMembership(segment, source, {
    previous: null,
    at: now,
    sourceVersion: 1,
    mode: "rebuild",
  });
  expect(old.change).toBeNull();
  const exit = updateMembership(segment, source, {
    previous: old.next,
    at: at(1000),
    sourceVersion: 1,
    mode: "live",
  });
  const reentry = updateMembership(
    segment,
    { ...source, events: [event("1", "open", 900), event("2", "click", 999)] },
    { previous: exit.next, at: at(1100), sourceVersion: 2, mode: "live" },
  );
  expect(reentry.next.member).toBe(true);
  expect(reentry.change).toBeNull();
});
test("incomplete aggregate policies cannot collapse into single-event tests", () => {
  const malformed = { type: "open", threshold: "8", operator: "gte", withinMs: 2000 };
  for (const value of [
    malformed,
    { ...malformed, sequence: ["open"] },
    { ...malformed, measure: "count", distinct: true },
    { sequence: "open", withinMs: 1 },
  ]) {
    expect(() => compileSegment({ ...options, dynamic: { activity: [value as never] } })).toThrow();
  }
});
test("relative predicates wake up on long local days, without changing when registration mutates", () => {
  const meeting = { type: "dateTime" as const, read: (record: string) => record };
  const local = compileSegment<string>({
    ...options,
    zone: "America/New_York",
    dynamic: {
      fields: { meeting },
      where: { match: "all", rules: [{ field: "meeting", operator: "during", values: ["today"] }] },
    },
  });
  const candidate = { ...source, record: "2026-11-01T04:30:00Z", events: [] };
  meeting.read = () => "2026-11-02T00:00:00-05:00";
  const result = local.evaluate(candidate, new Date("2026-11-01T05:30Z"));
  expect(result).toMatchObject({ member: true, nextCheck: new Date("2026-11-02T05:00Z") });
  expect(local.evaluate(candidate, result.nextCheck!).member).toBe(false);
});
test("decimal sums use base-ten input values", () => {
  const summed = compileSegment({
    ...options,
    dynamic: {
      activity: [
        {
          type: "order",
          measure: "sum",
          value: (e) => Number(e.data.price),
          threshold: "0.3",
          operator: "eq",
          withinMs: 2000,
        },
      ],
    },
  });
  const events = [0.1, 0.2].map((price) => ({
    ...event(String(price), "order", -10),
    data: { price },
  }));
  expect(summed.evaluate({ ...source, events }, now).member).toBe(true);
});

test("refuses asynchronous aggregate and clock readers", () => {
  for (const option of [
    { distinct: async () => "surprise" },
    { measure: "sum", value: async () => 0 },
  ]) {
    const evaluate = compileSegment({
      ...options,
      dynamic: {
        activity: [
          {
            measure: "count",
            operator: "gte",
            threshold: "1",
            type: "open",
            withinMs: 10000,
            ...option,
          } as never,
        ],
      },
    });
    expect(() => evaluate.evaluate(source, now)).toThrow();
  }
  const evalDate = compileSegment({
    ...options,
    dynamic: { related: () => true, nextChange: (async () => null) as never },
  });
  expect(() => evalDate.evaluate(source, now)).toThrow(SegmentsError);
});
test("an overdue entry cannot resume on unrelated new activity", () => {
  const first = updateMembership(segment, source, {
    previous: null,
    at: now,
    sourceVersion: 1,
    mode: "live",
  });
  const later = {
    ...source,
    events: [...source.events, event("c", "open", 3000), event("d", "click", 3100)],
  };
  expect(mayRun(first.change!, first.next, segment, later, at(3100), true)).toBe(false);
  const refreshed = updateMembership(segment, later, {
    previous: first.next,
    at: at(3100),
    sourceVersion: 2,
    mode: "live",
    reentry: "repeat",
  });
  expect(mayRun(first.change!, refreshed.next, segment, later, at(3100), true)).toBe(false);
  expect(refreshed.change?.generation).toBe(2);
});
test("the same source revision cannot describe different events in either order", () => {
  for (const events of [
    [...source.events, event("a", "other", -1000)],
    [event("a", "other", -1000), ...source.events],
  ]) {
    expect(() => segment.evaluate({ ...source, events }, now)).toThrow(SegmentsError);
  }
});
test("a queued freeze cannot observe work rolled back by a failed enqueue", async () => {
  const db = await createTestDatabase({ migrations });
  try {
    const blocked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const store = postgresSegments({
      executor: db.executor,
      segment,
      load: async () => ({ candidate: source, sourceVersion: 1 }),
      enqueue: async () => {
        blocked.resolve();
        await release.promise;
        throw Error("unavailable");
      },
    });
    await db.executor.transaction(async (tx) => {
      const client = store.inTransaction(tx);
      const write = client.refresh("ada", now, "live");
      await Promise.race([write, blocked.promise]);
      const freeze = client.freeze(now, 1);
      const member = client.get("ada");
      const due = client.due(at(1200));
      release.resolve();
      await expect(write).rejects.toThrow("unavailable");
      await expect(freeze).rejects.toThrow(SegmentsError);
      expect(await member).toBeNull();
      expect(await due).toEqual([]);
    });
  } finally {
    await db.close();
  }
});
test("refresh, rebuild and freeze capture caller-owned times and IDs immediately", async () => {
  const db = await createTestDatabase({ migrations });
  try {
    const store = postgresSegments({
      executor: db.executor,
      segment,
      load: async () => ({ candidate: source, sourceVersion: 1 }),
      enqueue: async () => {},
    });
    const when = at(0);
    const pending = store.refresh("ada", when, "live");
    when.setTime(at(5000).getTime());
    expect((await pending).next.member).toBe(true);
    const date = at(0),
      ids = ["ada"];
    const rebuilt = store.rebuild(ids, date);
    ids[0] = "other";
    date.setTime(at(5000).getTime());
    expect((await rebuilt).members).toBe(1);
    const frozenAt = at(0);
    const work = store.freeze(frozenAt, 1);
    frozenAt.setTime(at(2000).getTime());
    expect((await work).at).toBe(now.toISOString());
  } finally {
    await db.close();
  }
});
test("a late sweep checks the second expiry even when the first kept the member", () => {
  const active = compileSegment({
    ...options,
    dynamic: {
      activity: [
        { type: "open", measure: "count", operator: "gte", threshold: "1", withinMs: 10000 },
      ],
    },
  });
  const early = { ...source, events: [event("one", "open", 0), event("two", "open", 1000)] };
  const first = updateMembership(active, early, {
    previous: null,
    at: at(1500),
    sourceVersion: 1,
    mode: "live",
  });
  const later = { ...source, events: [...early.events, event("three", "open", 20000)] };
  const refresh = updateMembership(active, later, {
    previous: first.next,
    at: at(21000),
    sourceVersion: 2,
    mode: "live",
    reentry: "repeat",
  });
  expect(refresh.expired?.checkedAt).toEqual(at(11000));
  expect(refresh.change?.generation).toBe(2);
  expect(mayRun(first.change!, refresh.next, active, later, at(21000), true)).toBe(false);
});
test("a late sweep with many pending checks requires bounded catch-up", () => {
  const busy = compileSegment({
    ...options,
    dynamic: { related: () => true, nextChange: (_row, at) => new Date(at.getTime() + 1) },
  });
  const first = updateMembership(busy, source, {
    previous: null,
    at: now,
    sourceVersion: 1,
    mode: "live",
  });
  expect(() =>
    updateMembership(busy, source, {
      previous: first.next,
      at: at(1000),
      sourceVersion: 2,
      mode: "live",
    }),
  ).toThrow(expect.objectContaining({ code: "INCOMPLETE" }));
});
