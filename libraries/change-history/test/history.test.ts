import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { createChangeHistory, isChangeHistoryError } from "../src/index.ts";
import type { ChangeHistoryClient } from "../src/index.ts";
import { assertHeadsMatch, createTestChangeHistory } from "../src/testing.ts";
import type { TestChangeHistory } from "../src/testing.ts";

const kinds = {
  evidence: { fields: ["status", "excerpt", "url"], text: ["excerpt", "url"] },
  decision: { fields: ["status", "body"], text: ["body"] },
} as const;
type Kinds = typeof kinds;

const alice = { type: "user", id: "alice" };
const bot = { type: "assistant", id: "claude" };
const clock = fakeClock("2026-12-20T08:00:00.000Z");
let harness: TestChangeHistory<Kinds>;
let denied: Set<string>;
let t: ChangeHistoryClient<Kinds>;

beforeEach(async () => {
  denied = new Set();
  harness = await createTestChangeHistory({
    kinds,
    clock,
    authorize: ({ actor, operation }) => !denied.has(`${actor.id}:${operation}`),
  });
  t = harness.history.forTenant("acme");
});
afterEach(() => harness.close());

const evidence = (id: string, expectedVersion: number) =>
  ({ kind: "evidence", id, expectedVersion }) as const;

async function create(id: string, excerpt = "A quote") {
  const result = await t.record({
    actor: bot,
    operation: "evidence_add",
    key: `add-${id}`,
    request: { id, excerpt },
    target: evidence(id, 0),
    changes: { status: "proposed", excerpt },
  });
  expect(result.status).toBe("recorded");
  return result;
}

test("record creates a head, a revision and a feed entry, and returns the host's refs", async () => {
  const result = await t.record(
    {
      actor: bot,
      operation: "evidence_add",
      key: "k1",
      request: { excerpt: "Pricing is too high" },
      target: evidence("e1", 0),
      changes: { status: "proposed", excerpt: "Pricing is too high" },
    },
    async () => ({ evidence: "e1" }),
  );
  expect(result).toMatchObject({
    status: "recorded",
    result: { evidence: "e1" },
    change: {
      kind: "evidence",
      id: "e1",
      version: 1,
      operation: "evidence_add",
      fields: ["excerpt", "status"],
      actor: bot,
      createdAt: "2026-12-20T08:00:00.000Z",
      preparedId: null,
    },
  });
  expect(await t.head({ actor: alice, target: { kind: "evidence", id: "e1" } })).toEqual({
    kind: "evidence",
    id: "e1",
    version: 1,
    state: "live",
    changedBy: bot,
    changedAt: "2026-12-20T08:00:00.000Z",
  });
  const history = await t.history({ actor: alice, target: { kind: "evidence", id: "e1" } });
  expect(history?.items).toEqual([
    {
      version: 1,
      operation: "evidence_add",
      values: { status: "proposed", excerpt: "Pricing is too high" },
      removed: [],
      actor: bot,
      reason: null,
      createdAt: "2026-12-20T08:00:00.000Z",
    },
  ]);
  await assertHeadsMatch(t, alice, [{ kind: "evidence", id: "e1", version: 1 }]);
  await expect(
    assertHeadsMatch(t, alice, [{ kind: "evidence", id: "e1", version: 2 }]),
  ).rejects.toThrow(/differ/);
});

test("a retry with the same key replays, even with its keys in another order", async () => {
  const input = {
    actor: bot,
    operation: "evidence_add",
    key: "k1",
    request: { a: 1, b: [1, 2] },
    target: evidence("e1", 0),
    changes: { status: "proposed", excerpt: "x" },
  };
  await t.record(input, async () => ({ evidence: "e1" }));
  let applied = false;
  const replay = await t.record(
    { ...input, request: { b: [1, 2], a: 1 }, changes: { excerpt: "x", status: "proposed" } },
    async () => {
      applied = true;
    },
  );
  expect(replay).toEqual({ status: "replayed", result: { evidence: "e1" } });
  expect(applied).toBe(false);

  const conflict = t.record({ ...input, request: { a: 2 } });
  await expect(conflict).rejects.toSatisfy((error) =>
    isChangeHistoryError(error, "IDEMPOTENCY_CONFLICT"),
  );
});

test("a stale version names who changed the record and leaves no rows, not even the key", async () => {
  await create("e1");
  const stale = await t.record(
    {
      actor: alice,
      operation: "evidence_review",
      key: "review",
      request: {},
      target: evidence("e1", 3),
      changes: { status: "dismissed" },
    },
    async () => {
      throw new Error("must not run");
    },
  );
  expect(stale).toEqual({
    status: "stale",
    head: expect.objectContaining({ version: 1, changedBy: bot }),
  });
  // The key was released, so the same key now succeeds against the current version.
  const retried = await t.record({
    actor: alice,
    operation: "evidence_review",
    key: "review",
    request: {},
    target: evidence("e1", 1),
    changes: { status: "dismissed" },
  });
  expect(retried).toMatchObject({ status: "recorded", change: { version: 2 } });
  const creation = await t.record({
    actor: alice,
    operation: "evidence_add",
    key: "again",
    request: {},
    target: evidence("e1", 0),
    changes: { status: "proposed" },
  });
  expect(creation).toMatchObject({ status: "stale", head: { version: 2 } });
});

test("a host write that throws rolls back the library's rows and the host's own", async () => {
  await harness.executor.query("CREATE TABLE host_row (id text PRIMARY KEY)", []);
  const failing = harness.executor.transaction(async (tx) => {
    const inTx = t.inTransaction(tx);
    await inTx
      .record(
        {
          actor: bot,
          operation: "evidence_add",
          key: "k",
          request: {},
          target: evidence("e1", 0),
          changes: { status: "proposed" },
        },
        async (sp) => {
          await sp.query("INSERT INTO host_row VALUES ('e1')", []);
          throw new Error("host failure");
        },
      )
      .catch(() => undefined);
    // The host caught the failure and commits: nothing of the failed write may remain.
  });
  await failing;
  expect((await harness.executor.query("SELECT * FROM host_row", [])).rows).toEqual([]);
  expect(await t.head({ actor: alice, target: { kind: "evidence", id: "e1" } })).toBeNull();
});

test("the callback may write through the host's own transaction executor", async () => {
  await harness.executor.query("CREATE TABLE host_row (id text PRIMARY KEY)", []);
  await harness.executor.transaction(async (tx) => {
    const result = await t.inTransaction(tx).record(
      {
        actor: bot,
        operation: "evidence_add",
        key: "k",
        request: {},
        target: evidence("e1", 0),
        changes: { status: "proposed" },
      },
      async () => {
        await tx.query("INSERT INTO host_row VALUES ('e1')", []);
        return { evidence: "e1" };
      },
    );
    expect(result.status).toBe("recorded");
  });
  expect((await harness.executor.query("SELECT id FROM host_row", [])).rows).toEqual([
    { id: "e1" },
  ]);
});

test("unauthorized and missing targets answer alike", async () => {
  denied.add("alice:read");
  await create("e1");
  expect(await t.head({ actor: alice, target: { kind: "evidence", id: "e1" } })).toBeNull();
  expect(await t.head({ actor: bot, target: { kind: "evidence", id: "nope" } })).toBeNull();
  expect(await t.history({ actor: alice, target: { kind: "evidence", id: "e1" } })).toBeNull();
  denied.add("alice:record");
  expect(
    await t.record({
      actor: alice,
      operation: "evidence_review",
      key: "r",
      request: {},
      target: evidence("e1", 1),
      changes: { status: "dismissed" },
    }),
  ).toEqual({ status: "unavailable" });
});

test("input is validated before anything runs", async () => {
  const bad = (input: object) =>
    expect(t.record(input as never)).rejects.toSatisfy((error) =>
      isChangeHistoryError(error, "INVALID_INPUT"),
    );
  const base = {
    actor: bot,
    operation: "evidence_add",
    key: "k",
    request: {},
    target: evidence("e1", 0),
    changes: { status: "proposed" },
  };
  await bad({ ...base, target: { kind: "unknown", id: "x", expectedVersion: 0 } });
  await bad({ ...base, changes: { nope: 1 } });
  await bad({ ...base, changes: {} });
  await bad({ ...base, operation: "erase" });
  await bad({ ...base, target: evidence("e1", -1) });
  await bad({ ...base, request: { when: new Date() } });
  await bad({ ...base, actor: { type: "user" } });
  expect(() => harness.history.forTenant("")).toThrow();
});

test("history pages newest first", async () => {
  await create("e1");
  for (let version = 1; version <= 4; version += 1) {
    await t.record({
      actor: alice,
      operation: "evidence_edit",
      key: `edit-${version}`,
      request: {},
      target: evidence("e1", version),
      changes: { status: `s${version}` },
    });
  }
  const first = await t.history({ actor: alice, target: { kind: "evidence", id: "e1" }, limit: 2 });
  expect(first?.items.map((item) => item.version)).toEqual([5, 4]);
  const second = await t.history({
    actor: alice,
    target: { kind: "evidence", id: "e1" },
    limit: 2,
    cursor: first!.nextCursor,
  });
  expect(second?.items.map((item) => item.version)).toEqual([3, 2]);
  const third = await t.history({
    actor: alice,
    target: { kind: "evidence", id: "e1" },
    limit: 2,
    cursor: second!.nextCursor,
  });
  expect(third).toEqual({ items: [expect.objectContaining({ version: 1 })], nextCursor: null });
});

test("the feed returns each change once, filters by kind, and stays tenant scoped", async () => {
  await create("e1");
  await t.record({
    actor: alice,
    operation: "decision_add",
    key: "d1",
    request: {},
    target: { kind: "decision", id: "d1", expectedVersion: 0 },
    changes: { body: "Ship it" },
  });
  await harness.history.forTenant("other").record({
    actor: alice,
    operation: "evidence_add",
    key: "x",
    request: {},
    target: evidence("e9", 0),
    changes: { status: "proposed" },
  });
  const page = await t.changesSince({ actor: alice, limit: 1 });
  expect(page?.items.map((item) => item.id)).toEqual(["e1"]);
  expect(page?.more).toBe(true);
  const next = await t.changesSince({ actor: alice, cursor: page!.nextCursor });
  expect(next?.items.map((item) => item.id)).toEqual(["d1"]);
  expect(next?.more).toBe(false);
  const empty = await t.changesSince({ actor: alice, cursor: next!.nextCursor });
  expect(empty?.items).toEqual([]);

  const decisions = await t.changesSince({ actor: alice, kinds: ["decision"] });
  expect(decisions?.items.map((item) => item.id)).toEqual(["d1"]);
  // A later change after a filtered short page still appears once.
  await t.record({
    actor: alice,
    operation: "decision_edit",
    key: "d1e",
    request: {},
    target: { kind: "decision", id: "d1", expectedVersion: 1 },
    changes: { status: "final" },
  });
  const later = await t.changesSince({
    actor: alice,
    cursor: decisions!.nextCursor,
    kinds: ["decision"],
  });
  expect(later?.items.map((item) => [item.id, item.version])).toEqual([["d1", 2]]);

  await expect(t.changesSince({ actor: alice, cursor: "nope" })).rejects.toSatisfy((error) =>
    isChangeHistoryError(error, "INVALID_INPUT"),
  );
  denied.add("alice:feed");
  expect(await t.changesSince({ actor: alice })).toBeNull();
});

test("a feed reader's own uncommitted change is not returned to it", async () => {
  await harness.executor.transaction(async (tx) => {
    const inTx = t.inTransaction(tx);
    await inTx.record({
      actor: bot,
      operation: "evidence_add",
      key: "k",
      request: {},
      target: evidence("e1", 0),
      changes: { status: "proposed" },
    });
    expect((await inTx.changesSince({ actor: alice }))?.items).toEqual([]);
  });
  expect((await t.changesSince({ actor: alice }))?.items).toHaveLength(1);
});

test("readers move only when they acknowledge", async () => {
  await create("e1");
  expect(await t.readerCursor({ actor: alice, reader: "brief:alice" })).toBeNull();
  const page = await t.changesSince({ actor: alice });
  expect(await t.readerCursor({ actor: alice, reader: "brief:alice" })).toBeNull();
  expect(
    await t.acknowledge({ actor: alice, reader: "brief:alice", cursor: page!.nextCursor }),
  ).toEqual({ status: "acknowledged" });
  const cursor = await t.readerCursor({ actor: alice, reader: "brief:alice" });
  await create("e2");
  const since = await t.changesSince({ actor: alice, cursor });
  expect(since?.items.map((item) => item.id)).toEqual(["e2"]);
});

test("a snapshot reports the changes it did not see and which pins moved or were erased", async () => {
  await create("e1");
  await create("e2");
  await create("e3");
  let snapshotId = "";
  await harness.executor.transaction(async (tx) => {
    const inTx = t.inTransaction(tx);
    const draft = await inTx.beginSnapshot();
    const saved = await draft.save({
      actor: alice,
      label: "SNAP-D01-1",
      pin: [
        { kind: "evidence", id: "e1", version: 1 },
        { kind: "evidence", id: "e2", version: 1 },
        { kind: "evidence", id: "e3", version: 1 },
      ],
    });
    expect(saved.status).toBe("saved");
    if (saved.status === "saved") snapshotId = saved.snapshot.id;
    expect((await draft.save({ actor: alice, label: "SNAP-D01-1", pin: [] })).status).toBe(
      "label_taken",
    );
  });
  await t.record({
    actor: alice,
    operation: "evidence_edit",
    key: "edit",
    request: {},
    target: evidence("e2", 1),
    changes: { status: "corrected" },
  });
  await t.erase({ actor: alice, target: { kind: "evidence", id: "e3" }, reason: "Request" });

  const check = await t.checkSnapshot({ actor: alice, id: snapshotId });
  expect(check?.items.map((item) => [item.id, item.status])).toEqual([
    ["e1", "unchanged"],
    ["e2", "changed"],
    ["e3", "erased"],
  ]);
  const since = await t.changesSince({ actor: alice, snapshot: snapshotId });
  expect(since?.items.map((item) => [item.id, item.operation])).toEqual([
    ["e2", "evidence_edit"],
    ["e3", "erase"],
  ]);
  const resumed = await t.changesSince({ actor: alice, cursor: since!.nextCursor });
  expect(resumed?.items).toEqual([]);
  await expect(t.beginSnapshot()).rejects.toSatisfy((error) =>
    isChangeHistoryError(error, "TRANSACTION_REQUIRED"),
  );
  expect(await t.checkSnapshot({ actor: alice, id: "missing" })).toBeNull();
});

test("erasure removes the target's text from every library row and keeps a tombstone", async () => {
  const secret = "Sensitive customer quote 4417";
  await create("e1", secret);
  await t.record({
    actor: alice,
    operation: "evidence_edit",
    key: "edit",
    request: { note: secret },
    target: evidence("e1", 1),
    changes: { status: "reviewed", url: `https://x.test/${secret}` },
    reason: `Matches ${secret}`,
  });
  const prepared = await t.prepare({
    actor: bot,
    action: "erase_evidence",
    key: "p1",
    request: {},
    targets: [evidence("e1", 2)],
    summary: `Erase "${secret}"`,
  });
  expect(prepared.status).toBe("prepared");
  if (prepared.status !== "prepared") return;

  const confirmed = await t.confirm({ actor: alice, id: prepared.prepared.id }, async (scope) => {
    const erased = await scope.history.erase({
      actor: alice,
      target: { kind: "evidence", id: "e1" },
      reason: "Customer request",
    });
    expect(erased.status).toBe("erased");
    return { erased: "e1" };
  });
  expect(confirmed).toEqual({ status: "confirmed", result: { erased: "e1" } });

  // Every text or jsonb column in the schema, so a column added later is covered too.
  const { rows: columns } = await harness.executor.query<{
    table_name: string;
    column_name: string;
  }>(
    `SELECT table_name,column_name FROM information_schema.columns
     WHERE table_schema='change_history' AND table_name <> 'schema_migrations'
       AND data_type IN ('text','jsonb','ARRAY')`,
    [],
  );
  expect(columns.length).toBeGreaterThan(10);
  for (const { table_name, column_name } of columns) {
    const { rows } = await harness.executor.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM change_history."${table_name}" WHERE "${column_name}"::text LIKE '%4417%'`,
      [],
    );
    expect({ table_name, column_name, n: rows[0]!.n }).toEqual({ table_name, column_name, n: 0 });
  }

  const history = await t.history({ actor: alice, target: { kind: "evidence", id: "e1" } });
  expect(
    history?.items.map((item) => [item.version, item.operation, item.values, item.removed]),
  ).toEqual([
    [3, "erase", {}, []],
    [2, "evidence_edit", { status: "reviewed", url: null }, ["url"]],
    [1, "evidence_add", { status: "proposed", excerpt: null }, ["excerpt"]],
  ]);
  expect(history?.items[0]?.reason).toBe("Customer request");
  const feed = await t.changesSince({ actor: alice });
  expect(feed?.items.at(-1)).toMatchObject({
    operation: "erase",
    preparedId: prepared.prepared.id,
  });

  const after = await t.record({
    actor: alice,
    operation: "evidence_edit",
    key: "after",
    request: {},
    target: evidence("e1", 3),
    changes: { status: "back" },
  });
  expect(after).toMatchObject({ status: "erased", head: { state: "erased", version: 3 } });
  expect(await t.erase({ actor: alice, target: { kind: "evidence", id: "e1" } })).toMatchObject({
    status: "already_erased",
  });
  expect((await t.getPrepared({ actor: alice, id: prepared.prepared.id }))?.summary).toBeNull();
});

test("revisions cannot be rewritten outside erasure and redaction", async () => {
  await create("e1");
  await expect(
    harness.executor.query(
      `UPDATE change_history.revision SET field_values='{"excerpt":"forged"}'`,
      [],
    ),
  ).rejects.toMatchObject({ code: "23001" });
});

test("redaction records the new value and removes the old one from earlier revisions", async () => {
  await create("e1", "Call me at 555-0100 about pricing");
  const replayInput = {
    actor: bot,
    operation: "evidence_add",
    key: "add-e1",
    request: { id: "e1", excerpt: "Call me at 555-0100 about pricing" },
    target: evidence("e1", 0),
    changes: { status: "proposed", excerpt: "Call me at 555-0100 about pricing" },
  } as const;
  const redacted = await t.redact({
    actor: alice,
    target: evidence("e1", 1),
    field: "excerpt",
    value: "Call me at [redacted] about pricing",
  });
  expect(redacted).toMatchObject({
    status: "redacted",
    change: { version: 2, fields: ["excerpt"] },
  });
  const history = await t.history({ actor: alice, target: { kind: "evidence", id: "e1" } });
  expect(history?.items.map((item) => [item.operation, item.values, item.removed])).toEqual([
    ["redact", { excerpt: "Call me at [redacted] about pricing" }, []],
    ["evidence_add", { status: "proposed", excerpt: null }, ["excerpt"]],
  ]);
  // The operation row, whose hash covered the removed text, is gone: the old key is free.
  expect((await t.record(replayInput)).status).toBe("stale");
  await expect(
    t.redact({ actor: alice, target: evidence("e1", 2), field: "status" as never, value: "x" }),
  ).rejects.toSatisfy((error) => isChangeHistoryError(error, "INVALID_INPUT"));
  expect(
    await t.redact({ actor: alice, target: evidence("e1", 1), field: "excerpt", value: "y" }),
  ).toMatchObject({ status: "stale", head: { version: 2 } });
});

test("adopt gives an existing record a head once", async () => {
  expect(
    await t.adopt({ actor: alice, target: { kind: "evidence", id: "old" }, version: 7 }),
  ).toMatchObject({ status: "adopted", head: { version: 7 } });
  expect(
    await t.adopt({ actor: alice, target: { kind: "evidence", id: "old" }, version: 9 }),
  ).toMatchObject({ status: "exists", head: { version: 7 } });
  expect(
    (await t.history({ actor: alice, target: { kind: "evidence", id: "old" } }))?.items,
  ).toEqual([]);
  const edit = await t.record({
    actor: alice,
    operation: "evidence_edit",
    key: "e",
    request: {},
    target: evidence("old", 7),
    changes: { status: "kept" },
  });
  expect(edit).toMatchObject({ status: "recorded", change: { version: 8 } });
});

test("a prepared change runs once, records its effect, and replays its result", async () => {
  await create("e1");
  const input = {
    actor: bot,
    action: "dismiss_evidence",
    key: "p1",
    request: { id: "e1" },
    targets: [evidence("e1", 1)],
    params: { evidence: "e1" },
    summary: "Dismiss evidence e1",
  };
  const prepared = await t.prepare(input);
  expect(prepared).toMatchObject({
    status: "prepared",
    prepared: {
      action: "dismiss_evidence",
      targets: [{ kind: "evidence", id: "e1", version: 1 }],
      status: "pending",
      createdAt: "2026-12-20T08:00:00.000Z",
      expiresAt: "2026-12-20T08:30:00.000Z",
    },
  });
  if (prepared.status !== "prepared") return;
  expect(prepared.prepared.id).toMatch(/^[0-9a-f]{32}$/);
  expect(await t.prepare(input)).toMatchObject({ status: "replayed" });
  await expect(t.prepare({ ...input, summary: "Other" })).rejects.toSatisfy((error) =>
    isChangeHistoryError(error, "IDEMPOTENCY_CONFLICT"),
  );

  let runs = 0;
  const effect = async ({ history }: { history: ChangeHistoryClient<Kinds> }) => {
    runs += 1;
    await history.record({
      actor: alice,
      operation: "evidence_review",
      key: `confirm-${prepared.prepared.id}`,
      request: {},
      target: evidence("e1", 1),
      changes: { status: "dismissed" },
    });
    return { evidence: "e1" };
  };
  const id = prepared.prepared.id;
  expect(await t.confirm({ actor: alice, id }, effect)).toEqual({
    status: "confirmed",
    result: { evidence: "e1" },
  });
  expect(await t.confirm({ actor: alice, id }, effect)).toEqual({
    status: "already_confirmed",
    result: { evidence: "e1" },
  });
  expect(runs).toBe(1);
  const feed = await t.changesSince({ actor: alice });
  expect(feed?.items.at(-1)).toMatchObject({ version: 2, preparedId: id });
  expect(await t.getPrepared({ actor: alice, id })).toMatchObject({
    status: "confirmed",
    decidedBy: alice,
  });
  expect(await t.cancel({ actor: alice, id })).toMatchObject({ status: "not_pending" });
});

test("a prepare against a moved record is stale and stores nothing", async () => {
  await create("e1");
  const stale = await t.prepare({
    actor: bot,
    action: "dismiss",
    key: "p",
    request: {},
    targets: [evidence("e1", 2)],
    summary: "Dismiss",
  });
  expect(stale).toMatchObject({
    status: "stale",
    target: { kind: "evidence", id: "e1" },
    head: { version: 1 },
  });
  const fresh = await t.prepare({
    actor: bot,
    action: "dismiss",
    key: "p",
    request: {},
    targets: [evidence("e1", 1)],
    summary: "Dismiss",
  });
  expect(fresh.status).toBe("prepared");
});

test("an expired or stale confirmation is refused for good", async () => {
  await create("e1");
  await create("e2");
  const prepare = (key: string, id: string, ttlMs?: number) =>
    t.prepare({
      actor: bot,
      action: "dismiss",
      key,
      request: {},
      targets: [evidence(id, 1)],
      summary: "Dismiss",
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });
  const late = await prepare("late", "e1", 60_000);
  const moved = await prepare("moved", "e2");
  if (late.status !== "prepared" || moved.status !== "prepared") throw new Error("setup");

  clock.advance(60_000);
  expect((await t.getPrepared({ actor: alice, id: late.prepared.id }))?.status).toBe("expired");
  const never = async () => {
    throw new Error("must not run");
  };
  expect(await t.confirm({ actor: alice, id: late.prepared.id }, never)).toEqual({
    status: "expired",
  });
  expect(await t.confirm({ actor: alice, id: late.prepared.id }, never)).toEqual({
    status: "refused",
    reason: "expired",
  });

  await t.record({
    actor: alice,
    operation: "evidence_edit",
    key: "edit",
    request: {},
    target: evidence("e2", 1),
    changes: { status: "edited" },
  });
  expect(await t.confirm({ actor: alice, id: moved.prepared.id }, never)).toMatchObject({
    status: "stale",
    target: { kind: "evidence", id: "e2" },
    head: { version: 2 },
  });
  expect(await t.confirm({ actor: alice, id: moved.prepared.id }, never)).toEqual({
    status: "refused",
    reason: "stale",
  });
  await expect(prepare("long", "e1", 31 * 60_000)).rejects.toSatisfy((error) =>
    isChangeHistoryError(error, "INVALID_INPUT"),
  );
  clock.advance(-60_000);
});

test("a member who may not confirm leaves the action pending for one who may", async () => {
  await create("e1");
  const prepared = await t.prepare({
    actor: bot,
    action: "dismiss",
    key: "p",
    request: {},
    targets: [evidence("e1", 1)],
    summary: "Dismiss",
  });
  if (prepared.status !== "prepared") throw new Error("setup");
  denied.add("bob:confirm");
  const bob = { type: "user", id: "bob" };
  expect(await t.confirm({ actor: bob, id: prepared.prepared.id }, async () => ({}))).toEqual({
    status: "unavailable",
  });
  expect((await t.getPrepared({ actor: alice, id: prepared.prepared.id }))?.status).toBe("pending");
  expect(await t.cancel({ actor: alice, id: prepared.prepared.id })).toEqual({
    status: "cancelled",
  });
  expect(await t.confirm({ actor: alice, id: prepared.prepared.id }, async () => ({}))).toEqual({
    status: "cancelled",
  });
});

test("an effect that throws leaves the action pending and writes nothing", async () => {
  await create("e1");
  const prepared = await t.prepare({
    actor: bot,
    action: "dismiss",
    key: "p",
    request: {},
    targets: [evidence("e1", 1)],
    summary: "Dismiss",
  });
  if (prepared.status !== "prepared") throw new Error("setup");
  await harness.executor.transaction(async (tx) => {
    const outcome = await t
      .inTransaction(tx)
      .confirm({ actor: alice, id: prepared.prepared.id }, async ({ history }) => {
        await history.record({
          actor: alice,
          operation: "evidence_review",
          key: "r",
          request: {},
          target: evidence("e1", 1),
          changes: { status: "dismissed" },
        });
        throw new Error("effect failed");
      })
      .catch((error: Error) => error.message);
    expect(outcome).toBe("effect failed");
  });
  expect((await t.getPrepared({ actor: alice, id: prepared.prepared.id }))?.status).toBe("pending");
  expect((await t.head({ actor: alice, target: { kind: "evidence", id: "e1" } }))?.version).toBe(1);
});

test("sweep purges old replay keys and finished actions; eraseTenant removes a tenant", async () => {
  await create("e1");
  expect(await harness.history.sweep()).toEqual({ status: "idle" });
  clock.advance(31 * 24 * 60 * 60 * 1000);
  expect(await harness.history.sweep()).toEqual({ status: "done" });
  expect(await harness.history.sweep()).toEqual({ status: "idle" });
  clock.advance(-31 * 24 * 60 * 60 * 1000);

  await harness.history.forTenant("other").record({
    actor: alice,
    operation: "evidence_add",
    key: "x",
    request: {},
    target: evidence("e9", 0),
    changes: { status: "proposed" },
  });
  expect(await harness.history.eraseTenant("acme")).toEqual({ status: "done" });
  expect(await t.head({ actor: alice, target: { kind: "evidence", id: "e1" } })).toBeNull();
  expect(
    await harness.history
      .forTenant("other")
      .head({ actor: alice, target: { kind: "evidence", id: "e9" } }),
  ).not.toBeNull();
});

test("setup refuses a short secret and text fields outside the kind", () => {
  const store = harness.store;
  const authorize = () => true;
  expect(() => createChangeHistory({ store, kinds, requestSecret: "short", authorize })).toThrow();
  expect(() =>
    createChangeHistory({
      store,
      kinds: { a: { fields: ["x"], text: ["y"] } },
      requestSecret: "x".repeat(32),
      authorize,
    }),
  ).toThrow();
});
