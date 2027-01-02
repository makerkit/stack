import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { checkSchema, migrate } from "@makerkit/stack-kit/sql";
import type { JsonObject } from "@makerkit/stack-kit";
import { createEvents, isEventsError, type EventInput } from "@makerkit/events";
import { migrations } from "@makerkit/events/postgres";
import { createTestEvents, type TestEvents } from "@makerkit/events/testing";

const definitions = {
  "email.opened": {
    1: (data: JsonObject) => {
      if (typeof data.issueId !== "string") throw new Error("Unexpected personal data");
      return { issueId: data.issueId };
    },
    2: (data: JsonObject) => ({
      issueId: typeof data.issueId === "string" ? data.issueId : "",
      machine: Boolean(data.machine),
    }),
  },
  "trial.started": { 1: (data: JsonObject) => data },
};
const activity: EventInput<typeof definitions> = {
  source: "provider",
  eventId: "receipt-1",
  subjectId: "contact-1",
  type: "email.opened",
  version: 1,
  data: { issueId: "newsletter-1" },
  occurredAt: new Date("2025-12-22T02:00:00Z"),
};
const live = { mode: "live" } as const;
const backfill = { mode: "backfill" } as const;

let db: TestEvents<typeof definitions>;
beforeAll(async () => {
  db = await createTestEvents({
    definitions,
    schema: "Activity",
    enqueueLive: async ({ tx, event }) => {
      await tx.query("insert into queue values ($1,$2)", [event.tenantId, event.eventId]);
      if (event.eventId === "throw") throw new Error("enqueue failed");
    },
  });
  await db.executor.query("create table queue(tenant_id text,event_id text)", []);
});
afterAll(async () => {
  await db?.close();
});

test("custom schema installs once and repeated migration leaves the same ledger", async () => {
  const options = { executor: db.executor, schema: "Activity", migrations };
  await migrate(options);
  await checkSchema(options);
});

test("one live enqueue per source key, even within the batch or after a backfill", async () => {
  const a = db.events.forTenant("a");
  const b = db.events.forTenant("b");
  const late = { ...activity, eventId: "late" };
  const results = await a.ingest([activity, activity, { ...activity, source: "manual" }], live);
  expect(results.map((r) => r.status)).toEqual(["recorded", "duplicate", "recorded"]);
  expect(results[0]?.event).toEqual({
    ...activity,
    tenantId: "a",
    ingestedAt: db.clock.now(),
    revision: 1,
    mode: "live",
  });
  await a.ingest([late], backfill);
  expect(await a.ingest([late], live)).toMatchObject([
    { status: "duplicate", event: { mode: "backfill" } },
  ]);
  expect(await b.ingest([activity], live)).toMatchObject([{ status: "recorded" }]);
  const { rows } = await db.executor.query("select * from queue where tenant_id='a'", []);
  expect(rows).toEqual(
    Array.from({ length: 2 }, () => ({ tenant_id: "a", event_id: "receipt-1" })),
  );
  expect((await b.list()).items).toHaveLength(1);
});

test("late corrections replace the event time without replaying live actions or displacing a retry", async () => {
  const client = db.events.forTenant("correct");
  await client.ingest([activity], live);
  db.clock.advance(1000);
  const corrected = {
    ...activity,
    occurredAt: "2025-12-23T02:00:00+00:00",
    version: 2 as const,
    data: { issueId: "newsletter-2", machine: true },
    expectedRevision: 1,
  };
  expect(await client.correct({ ...corrected, subjectId: "another" })).toEqual({
    status: "unavailable",
  });
  expect(await client.correct(corrected)).toMatchObject({
    status: "corrected",
    event: {
      revision: 2,
      mode: "correction",
      occurredAt: new Date(corrected.occurredAt),
      ingestedAt: db.clock.now(),
    },
  });
  expect(await client.correct(corrected)).toEqual({ status: "stale" });
  expect(await client.ingest([activity], live)).toMatchObject([
    { status: "duplicate", event: { revision: 1 } },
  ]);
  await expect(client.ingest([corrected], live)).rejects.toMatchObject({ code: "KEY_CONFLICT" });
  expect((await client.list({ to: corrected.occurredAt })).items).toEqual([]);
  expect((await client.list({ from: corrected.occurredAt })).items).toMatchObject([
    { revision: 2, data: corrected.data },
  ]);
  const first = await client.replay({ limit: 1 });
  expect(first.items).toMatchObject([{ revision: 1 }]);
  const next = await client.replay({ cursor: first.nextCursor });
  expect(next.items).toMatchObject([{ revision: 2 }]);
  expect(await client.replay({ cursor: next.nextCursor })).toEqual({
    items: [],
    nextCursor: next.nextCursor,
  });
  expect(
    (await db.executor.query("select * from queue where tenant_id='correct'", [])).rows,
  ).toHaveLength(1);
});

test("bounded pages honor same-instant ties and restore filter scope on the next read", async () => {
  const client = db.events.forTenant("pages");
  const events = Array.from({ length: 250 }, (_, index) => ({
    ...activity,
    eventId: String(index),
  }));
  await client.ingest([...events], backfill);
  const first = await client.list({ limit: 129 });
  const second = await client.list({ limit: 129, cursor: first.nextCursor });
  expect(second.nextCursor).toBeNull();
  expect(new Set([...first.items, ...second.items].map((e) => e.eventId)).size).toBe(250);
  expect((await client.list({ subjectId: "missing" })).items).toEqual([]);
  expect((await client.list({ type: "missing" })).items).toEqual([]);
  await expect(client.replay({ cursor: first.nextCursor })).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  await expect(client.ingest([...events, activity], live)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
});

test("failed hook, owner abort, and a caught key conflict each roll back their own writes", async () => {
  const client = db.events.forTenant("rollback");
  await expect(client.ingest([activity, { ...activity, eventId: "throw" }], live)).rejects.toThrow(
    "enqueue failed",
  );
  await expect(
    db.executor.transaction(async (tx) => {
      await client.inTransaction(tx).ingest([activity], live);
      throw new Error("owner abort");
    }),
  ).rejects.toThrow("owner abort");
  expect((await client.list()).items).toEqual([]);
  expect(
    (await db.executor.query("select * from queue where tenant_id='rollback'", [])).rows,
  ).toEqual([]);
  await db.executor.transaction(async (tx) => {
    const scoped = client.inTransaction(tx);
    await scoped.ingest([activity], backfill);
    await expect(
      scoped.ingest(
        [
          { ...activity, eventId: "new" },
          { ...activity, subjectId: "wrong" },
        ],
        live,
      ),
    ).rejects.toMatchObject({ code: "KEY_CONFLICT" });
    await expect(scoped.ingest([{ ...activity, eventId: "throw" }], live)).rejects.toThrow(
      "enqueue failed",
    );
    await tx.query("select 1", []);
  });
  expect((await client.list()).items).toHaveLength(1);
  expect(
    (await db.executor.query("select * from queue where tenant_id='rollback'", [])).rows,
  ).toEqual([]);
  expect(() => client.inTransaction(db.executor)).toThrow(
    expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
  );
});

test("erasure immediately hides every revision, rejects new keys, and drains payloads in bounded pages", async () => {
  const client = db.events.forTenant("erasure");
  const other = db.events.forTenant("erasure-other");
  await other.ingest([activity], backfill);
  await client.ingest(
    [
      activity,
      { ...activity, eventId: "two" },
      { ...activity, eventId: "three", subjectId: "other" },
    ],
    backfill,
  );
  await client.correct({ ...activity, expectedRevision: 1 });
  expect(await client.eraseSubject({ subjectId: activity.subjectId, limit: 1 })).toEqual({
    status: "retry",
    removed: 1,
  });
  expect((await client.list()).items).toMatchObject([{ subjectId: "other" }]);
  expect((await client.replay()).items).toMatchObject([{ subjectId: "other" }]);
  expect(
    await client.ingest([activity, { ...activity, eventId: "arrived-after-deletion" }], live),
  ).toEqual([
    { status: "retired", event: null },
    { status: "retired", event: null },
  ]);
  expect(await client.eraseSubject({ subjectId: activity.subjectId })).toEqual({
    status: "done",
    removed: 1,
  });
  expect(await client.expire({ before: activity.occurredAt })).toEqual({
    status: "done",
    removed: 0,
  });
  expect(await client.expire({ before: "2025-12-23T00:00:00Z" })).toEqual({
    status: "done",
    removed: 1,
  });
  expect(
    await client.ingest([{ ...activity, eventId: "three", subjectId: "other" }], live),
  ).toEqual([{ status: "retired", event: null }]);
  expect(
    (
      await db.executor.query('select data from "Activity".revision where tenant_id=$1', [
        "erasure",
      ])
    ).rows,
  ).toEqual([]);
  expect((await other.list()).items).toHaveLength(1);
});

test("rejects malformed versions, payloads, offsets and schema errors before touching the store", async () => {
  const client = db.events.forTenant("invalid");
  for (const patch of [
    { version: 0 },
    { version: 3 },
    { type: "toString" },
    { occurredAt: "2025-02-29T00:00:00Z" },
    { occurredAt: "2026-07-10T12:01" },
    { data: { issueId: 123 } },
    { data: { issueId: "a\0" } },
    { data: { issueId: "a".repeat(16385) } },
    { data: { issueId: "a", nan: Number.NaN } },
    { data: { issueId: "a", date: new Date() } },
  ]) {
    const error = await client
      .ingest([activity, { ...activity, ...patch } as typeof activity], live)
      .catch((e) => e);
    expect(isEventsError(error, "INVALID_INPUT")).toBe(true);
    expect(JSON.stringify(error)).not.toContain("personal data");
  }
  await expect(
    client.ingest([activity, { ...activity, subjectId: "conflict" }], live),
  ).rejects.toMatchObject({ code: "KEY_CONFLICT" });
  expect((await client.list()).items).toEqual([]);
});

test("system clock timestamps are millisecond dates and no host enqueue hook is required", async () => {
  const client = createEvents({ store: db.store, definitions }).forTenant("clock");
  const [result] = await client.ingest([activity], live);
  expect(result?.event?.ingestedAt).toBeInstanceOf(Date);
});

test("missing host transactions never fall back to an independent commit", () => {
  expect(() => db.events.forTenant("host").inTransaction(undefined as never)).toThrow(
    expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
  );
});

test("an asynchronous parser is refused without leaking a background rejection", async () => {
  const parser = async () => {
    throw new Error("host error");
  };
  const events = createEvents({
    store: db.store,
    definitions: { "email.opened": { 1: parser as never } },
  });
  await expect(events.forTenant("async").ingest([activity as never], live)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
  expect((await events.forTenant("async").list()).items).toEqual([]);
});

test("sibling event reads wait for a rejected live enqueue to roll back", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const client = createEvents({
    store: db.store,
    definitions,
    async enqueueLive() {
      entered.resolve();
      await release.promise;
      throw new Error("rejected");
    },
  }).forTenant("private");
  await db.executor.transaction(async (tx) => {
    const scoped = client.inTransaction(tx);
    const writing = expect(scoped.ingest([activity], live)).rejects.toThrow("rejected");
    await entered.promise;
    const reading = scoped.list();
    release.resolve();
    await writing;
    expect((await reading).items).toEqual([]);
  });
});
