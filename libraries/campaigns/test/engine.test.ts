import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import {
  campaignMessaging,
  defaultMessagingSchema,
  type CampaignMessagingOptions,
} from "@makerkit/campaigns/messaging";
import { migrations, type CampaignReview } from "@makerkit/campaigns/postgres";
import { MessageNotSentError, MessageRejectedError, type MessageSender } from "@makerkit/messaging";
import { migrations as messaging } from "@makerkit/messaging/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { createTestDatabase, fakeClock, type TestDatabase } from "@makerkit/stack-kit/testing";

const clock = fakeClock();
const initial = clock.now();
const capacity = { providerId: "mailbox", maxConcurrent: 4, maxMessages: 50, windowMs: 60_000 };
const options: CampaignMessagingOptions = {
  capacity,
  clock,
  check: async () => ({ action: "send" }),
};
const review: CampaignReview = {
  subjectId: "notice",
  content: { channel: "push", topic: "closure", payload: { day: "Monday" } },
  recipients: [{ recipientId: "member" }],
  sendAt: initial,
  expiresAt: new Date(+initial + 86400000),
};
const accepted: MessageSender = async ({ id }) => ({
  reference: { mailbox: "push", providerId: id },
});
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ migrations });
  await migrate({ executor: db.executor, migrations: messaging, schema: defaultMessagingSchema });
  await db.executor.query("CREATE TABLE usage_test (kind text, units int)", []);
});
afterEach(async () => {
  clock.set(initial);
  await db.executor.query(
    "TRUNCATE campaigns.campaign,campaigns.admission,campaigns.provider,campaigns.recovery,campaign_messaging.message,usage_test CASCADE",
    [],
  );
});
afterAll(async () => db?.close());

function create(overrides: Partial<CampaignMessagingOptions> = {}) {
  const engine = campaignMessaging(db.executor, { ...options, ...overrides });
  return { engine, north: engine.forTenant("north"), south: engine.forTenant("south") };
}

test("replacement fences the prior review, isolates tenants, freezes content and excludes recipients", async () => {
  const { north, south, engine } = create();
  const old = await north.review(review);
  const payload = { day: "Tuesday" };
  const recipients = [
    { recipientId: "guest", exclusion: "NO_PERMISSION" },
    { recipientId: "member" },
  ];
  const promise = north.review({
    ...review,
    replaces: old.revision,
    content: { ...review.content, payload },
    recipients,
  });
  payload.day = "Wednesday";
  recipients.reverse();
  const row = await promise;
  expect(row).toMatchObject({ total: 1, excluded: 1, content: { payload: { day: "Tuesday" } } });
  expect(await north.get(old)).toMatchObject({ status: "superseded" });
  await expect(north.confirm(old)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(south.confirm(row)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await south.get(row)).toBeNull();
  expect(await north.recipients({ ...row, limit: 1 })).toMatchObject({
    items: [{ status: "excluded", exclusion: "NO_PERMISSION" }],
    next: 1,
  });
  expect(await engine.deliverNext(accepted)).toEqual({ status: "idle" });
  await north.confirm(row);
  await expect(north.review({ ...review, replaces: row.revision })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const results = await engine.run({
    limit: 2,
    concurrency: 1,
    send: async (d, signal) => {
      expect(d.payload).toEqual({ day: "Tuesday" });
      expect(d.recipientId).toBe("member");
      return accepted(d, signal);
    },
  });
  expect(results).toMatchObject([{ status: "done" }, { status: "idle" }]);
  expect(await north.get(row)).toMatchObject({
    accepted: 1,
    processed: 1,
    delivered: 0,
    status: "complete",
  });
  const [item] = (await north.recipients({ ...row, after: 1 })).items;
  const receipt = { reference: item!.reference!, status: "delivered" as const };
  expect(await south.receipt(receipt)).toEqual({ status: "unmatched" });
  expect(await north.receipt(receipt)).toEqual({ status: "recorded" });
  expect(await north.receipt(receipt)).toEqual({ status: "duplicate" });
  expect(await north.get(row)).toMatchObject({ accepted: 1, processed: 1, delivered: 1 });
});
test("a rolled-back reservation leaves no confirmed campaign, and concurrent confirmations cannot reserve twice", async () => {
  const { north } = create({
    reserve: async (tx, { total }) => {
      await tx.query("INSERT INTO usage_test VALUES ('reserve',$1)", [total]);
    },
    settle: async (tx, { released }) => {
      await tx.query("INSERT INTO usage_test VALUES ('release',$1)", [released]);
    },
  });
  const row = await north.review(review);
  await expect(
    db.executor.transaction(async (tx) => {
      await north.inTransaction(tx).confirm(row);
      throw new Error("abort");
    }),
  ).rejects.toThrow("abort");
  expect((await north.get(row))?.status).toBe("review");
  await north.confirm(row);
  await north.confirm(row);
  await north.cancel(row);
  await north.cancel(row);
  expect((await db.executor.query("SELECT * FROM usage_test ORDER BY kind", [])).rows).toEqual([
    { kind: "release", units: 1 },
    { kind: "reserve", units: 1 },
  ]);
});

test("schedule and pause survive restarts, expiry while paused cancels every open recipient", async () => {
  const { north, engine } = create();
  const row = await north.review({ ...review, sendAt: new Date(+initial + 10000) });
  await north.confirm(row);
  expect(await engine.deliverNext(accepted)).toEqual({ status: "idle" });
  await north.pause(row);
  clock.advance(10000);
  expect(await create().engine.deliverNext(accepted)).toEqual({ status: "idle" });
  await north.resume(row);
  const { engine: quiet } = create({
    check: async () => ({ action: "defer", until: new Date(+initial + 60000) }),
  });
  expect(await quiet.deliverNext(accepted)).toMatchObject({ status: "deferred" });
  expect((await north.recipients(row)).items[0]).toMatchObject({
    attempts: 0,
    retryAt: new Date(+initial + 60000),
  });
  await north.pause(row);
  clock.set(row.expiresAt);
  await create().engine.deliverNext(accepted);
  expect(await north.get(row)).toMatchObject({
    status: "expired",
    processed: 1,
    expired: 1,
    accepted: 0,
  });
});

test("quiet hours and recipient frequency defer without spending attempts, then recheck live consent", async () => {
  const { engine, north } = create({ frequencyLimit: { maxMessages: 1, windowMs: 60_000 } });
  await north.confirm(await north.review(review));
  const next = await north.confirm(await north.review({ ...review, subjectId: "next" }));
  expect(await engine.deliverNext(accepted)).toMatchObject({ status: "done" });
  expect(await engine.deliverNext(accepted)).toMatchObject({ status: "deferred" });
  expect((await north.recipients(next)).items[0]).toMatchObject({
    reason: "FREQUENCY_LIMIT",
    attempts: 0,
  });
  clock.advance(60000);
  const optedOut = create({ check: async () => ({ action: "skip", reason: "OPT_OUT" }) });
  expect(await optedOut.engine.deliverNext(accepted)).toMatchObject({ status: "skipped" });
  expect(await north.get(next)).toMatchObject({ status: "complete", skipped: 1 });
});

test("unknown retains usage and requires evidence, a failed receipt is distinct from provider refusal", async () => {
  const { engine, north } = create({
    settle: async (tx, { used }) => {
      await tx.query("INSERT INTO usage_test VALUES ('used',$1)", [used]);
    },
  });
  const row = await north.confirm(
    await north.review({ ...review, recipients: [{ recipientId: "A" }, { recipientId: "B" }] }),
  );
  await engine.run({
    limit: 2,
    concurrency: 1,
    send: async (d) => {
      if (d.recipientId === "A") throw new MessageRejectedError("BOUNCE");
      throw new Error("transport lost");
    },
  });
  expect((await db.executor.query("SELECT * FROM usage_test", [])).rows).toEqual([
    { kind: "used", units: 1 },
  ]);
  expect(await north.get(row)).toMatchObject({ processed: 2, failed: 1, unknown: 1, accepted: 0 });
  const { items } = await north.recipients({ ...row, issuesOnly: true });
  expect(items).toMatchObject([{ reason: "PROVIDER_BOUNCE" }, { reason: "SEND_FAILED" }]);
  const id = items[1]!.messageId!;
  const reference = { mailbox: "push", providerId: "accepted" };
  expect(await north.reconcile({ id, status: "sent", reference })).toEqual({ status: "recorded" });
  await north.receipt({ reference, status: "failed" });
  expect(await north.get(row)).toMatchObject({
    failed: 1,
    deliveryFailed: 1,
    unknown: 0,
    accepted: 1,
  });
  expect((await north.history({ id })).items.map((event) => event.type)).toContain("reconciled");
  expect(await engine.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("lost settlement and failed recovery hook leave durable, terminal ambiguity and never resend", async () => {
  const { engine, north } = create({
    settle: async () => {
      throw new Error("settlement interrupted");
    },
  });
  const row = await north.confirm(await north.review(review));
  let calls = 0;
  const send: MessageSender = async (d, s) => {
    calls++;
    return accepted(d, s);
  };
  await expect(engine.deliverNext(send)).rejects.toThrow("settlement interrupted");
  expect(await north.get(row)).toMatchObject({ sending: 1, accepted: 0 });
  clock.advance(121000);
  await expect(engine.deliverNext(send)).rejects.toThrow("settlement interrupted");
  clock.advance(30000);
  expect(await create().engine.deliverNext(send)).toEqual({ status: "idle" });
  expect(await north.get(row)).toMatchObject({ status: "complete", unknown: 1 });
  expect(calls).toBe(1);
});

test("a provider refusal cools other tenants, then retries through Messaging with the same key", async () => {
  const { engine, north, south } = create({
    retry: { maxAttempts: 2, initialDelayMs: 2000, maxDelayMs: 2000, multiplier: 1 },
  });
  await north.confirm(await north.review(review));
  await south.confirm(await south.review(review));
  const keys: string[] = [];
  const send: MessageSender = async (d, s) => {
    keys.push(d.idempotencyKey);
    if (keys.length === 1) throw new MessageNotSentError();
    return accepted(d, s);
  };
  expect(await engine.deliverNext(send)).toMatchObject({ status: "retry", tenantId: "north" });
  expect(await engine.deliverNext(send)).toMatchObject({ status: "deferred", tenantId: "south" });
  clock.advance(1000);
  expect(await engine.deliverNext(send)).toMatchObject({ status: "done", tenantId: "south" });
  clock.advance(1000);
  expect(await engine.deliverNext(send)).toMatchObject({ status: "done", tenantId: "north" });
  expect(keys[2]).toBe(keys[0]);
});

test("campaign turns rotate across tenants and lanes share one step budget", async () => {
  const { north, south, engine } = create();
  const recipients = Array.from({ length: 8 }, (_, i) => ({ recipientId: String(i) }));
  const a = await north.confirm(await north.review({ ...review, recipients }));
  const b = await south.confirm(await south.review({ ...review, recipients }));
  expect(await engine.run({ send: accepted, limit: 4, concurrency: 3 })).toHaveLength(4);
  expect(await north.get(a)).toMatchObject({ accepted: 2, pending: 6 });
  expect(await south.get(b)).toMatchObject({ accepted: 2, pending: 6 });
});

test("a malformed review fails closed before any reservation or publication", async () => {
  const { north } = create({ maxRecipients: 2 });
  for (const bad of [
    { ...review, expiresAt: review.sendAt },
    { ...review, content: { ...review.content, payload: { bad: Number.NaN } } },
    { ...review, recipients: [...review.recipients, ...review.recipients] },
    { ...review, recipients: [{ recipientId: "", exclusion: "no" }] },
  ])
    await expect(north.review(bad)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(
    north.review({ ...review, recipients: Array(3).fill({ recipientId: "a" }) }),
  ).rejects.toMatchObject({ code: "AUDIENCE_TOO_LARGE" });
  const row = await north.review({
    ...review,
    recipients: [{ recipientId: "one", exclusion: "OPT_OUT" }],
  });
  await expect(north.confirm(row)).rejects.toMatchObject({ code: "CONFLICT" });
});

test.each(["expiry", "recovery"])(
  "a failing %s hook leaves the worker available to other tenants",
  async (kind) => {
    const { engine, north, south } = create({
      settle: async (_tx, { tenantId }) => {
        if (tenantId === "north") throw new Error("reservation service unavailable");
      },
    });
    const row = await north.confirm(await north.review(review));
    if (kind === "expiry") clock.set(row.expiresAt);
    else {
      await expect(engine.deliverNext(accepted)).rejects.toThrow("reservation service");
      clock.advance(121000);
    }
    await expect(engine.deliverNext(accepted)).rejects.toThrow("reservation service");
    await south.confirm(
      await south.review({ ...review, expiresAt: new Date(+clock.now() + 86400000) }),
    );
    expect(await engine.deliverNext(accepted)).toMatchObject({ status: "done", tenantId: "south" });
    expect(await north.get(row)).toMatchObject({
      maintenanceRetryAt: new Date(+clock.now() + 30000),
    });
    clock.advance(30000);
    await create().engine.deliverNext(accepted);
    expect(await north.get(row)).toMatchObject({ processed: 1, maintenanceRetryAt: null });
  },
);

test("a partial audience cannot release a reservation", async () => {
  const { engine, north } = create();
  const row = await north.confirm(
    await north.review({ ...review, recipients: [{ recipientId: "a" }, { recipientId: "b" }] }),
  );
  await engine.deliverNext(accepted);
  await db.executor.query(
    "DELETE FROM campaigns.recipient WHERE tenant_id=$1 AND revision=$2 AND status='sent'",
    ["north", row.revision],
  );
  await expect(engine.deliverNext(accepted)).rejects.toMatchObject({ code: "INCONSISTENT_TOTAL" });
  expect(await north.get(row)).toMatchObject({ settledAt: null });
});

test("a tenant with many ready campaigns cannot monopolize the first turns", async () => {
  const { north, south, engine } = create();
  for (const subjectId of ["a", "b", "c", "d"])
    await north.confirm(await north.review({ ...review, subjectId }));
  await south.confirm(await south.review(review));
  expect(await engine.run({ send: accepted, concurrency: 1, limit: 2 })).toMatchObject([
    { tenantId: "north" },
    { tenantId: "south" },
  ]);
});

test("review content is stored once even for a large audience", async () => {
  const { north, engine } = create();
  await north.confirm(
    await north.review({
      ...review,
      content: { ...review.content, payload: { template: "x".repeat(60000) } },
    }),
  );
  const step = await engine.deliverNext(async (d, s) => {
    expect(d.payload.template).toHaveLength(60000);
    return accepted(d, s);
  });
  expect(step).toMatchObject({ status: "done" });
  const { rows } = await db.executor.query<{ bytes: number }>(
    "SELECT octet_length(payload::text) AS bytes FROM campaign_messaging.message",
    [],
  );
  expect(rows[0]!.bytes).toBeLessThan(100);
});

test("provider reference collisions preserve the original binding and fence ambiguous submissions", async () => {
  const { engine, north } = create();
  const row = await north.confirm(
    await north.review({
      ...review,
      recipients: [{ recipientId: "first" }, { recipientId: "second" }],
    }),
  );
  const reference = { mailbox: "push", providerId: "same-reference" };
  const send = async () => ({ reference });
  expect(await engine.deliverNext(send)).toMatchObject({ status: "done" });
  expect(await engine.deliverNext(send)).toMatchObject({ outcome: "unknown" });
  expect(await north.getByReference(reference)).toMatchObject({ recipientId: "first" });
  expect(await north.get(row)).toMatchObject({ accepted: 1, unknown: 1 });
  await expect(
    db.executor.transaction(async (tx) => {
      await north.inTransaction(tx).receipt({ reference, status: "delivered" });
      throw new Error("host rollback");
    }),
  ).rejects.toThrow("host rollback");
  expect(await north.get(row)).toMatchObject({ delivered: 0 });
  expect(await north.getByReference(reference)).toMatchObject({ receipt: null });
  expect(await engine.deliverNext(send)).toEqual({ status: "idle" });
});

test("an interrupted consent check leaves no attempt and rechecks after its checking lease", async () => {
  const { engine, north } = create({
    check: async () => {
      throw new Error("policy unavailable");
    },
  });
  const row = await north.confirm(await north.review(review));
  await expect(engine.deliverNext(accepted)).rejects.toThrow("policy unavailable");
  expect((await north.recipients(row)).items).toMatchObject([{ status: "pending", attempts: 0 }]);
  clock.advance(121000);
  const restored = create({ check: async () => ({ action: "skip", reason: "OPT_OUT" }) });
  expect(await restored.engine.deliverNext(accepted)).toMatchObject({ status: "skipped" });
  expect(await north.get(row)).toMatchObject({ skipped: 1, accepted: 0 });
});

test("an interrupted review response can be recovered by subject without weakening the original confirmation fence", async () => {
  const { north, south } = create();
  const subject = { subjectId: review.subjectId };
  const first = await north.review(review);
  expect(await north.current(subject)).toEqual(first);
  expect(await south.current(subject)).toBeNull();
  const latest = await north.review({ ...review, replaces: first.revision });
  expect(await north.current(subject)).toEqual(latest);
  await expect(north.confirm(first)).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    db.executor.transaction(async (tx) => {
      await north.inTransaction(tx).confirm(latest);
      expect(await north.inTransaction(tx).current(subject)).toMatchObject({ status: "scheduled" });
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await north.current(subject)).toEqual(latest);
});
