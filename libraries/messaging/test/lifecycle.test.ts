import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import { createMessaging, MessageNotSentError } from "../src/index.ts";
import type { MessagingOptions, MessageInput } from "../src/index.ts";
import { createTestMessaging, type TestMessaging } from "../src/testing.ts";

const initial = "2027-01-01T00:00:00.000Z";
const clock = fakeClock(initial);
const later = (ms: number) => new Date(Date.parse(initial) + ms);
const scope = { recipientId: "patient", subject: "visit/42" };
const step = { topic: "reminder", channel: "sms", payload: { visit: "42" }, scheduleKey: "before" };
const request = { ...scope, ...step, version: 1 };
const input: MessageInput = {
  ...scope,
  key: "before",
  topic: step.topic,
  channel: step.channel,
  payload: step.payload,
};
const reference = { mailbox: "clinic", providerId: "123" };
const send = async () => ({ reference });
const invalid = { code: "INVALID_INPUT" };
let db: TestMessaging;
let client: ReturnType<TestMessaging["messaging"]["forTenant"]>;
beforeAll(async () => {
  db = await createTestMessaging({ clock });
  client = db.messaging.forTenant("a");
});
afterEach(async () => {
  clock.set(initial);
  await db.executor.query("DELETE FROM messaging.message", []);
});
afterAll(async () => db.close());
function worker(canSend: NonNullable<MessagingOptions["canSend"]>) {
  return createMessaging({ store: db.store, clock, canSend });
}

test("versions replace pending messages once and keep ordinary keys independent", async () => {
  const first = await client.schedule(request);
  expect(first.status).toBe("scheduled");
  const second = await client.schedule({ ...request, version: 2, sendAt: later(1000) });
  expect(second.status).toBe("replaced");
  expect(await client.schedule(request)).toEqual({ status: "stale", id: second.id });
  expect(
    await client.schedule({ ...request, version: 2, sendAt: "2027-01-01T01:00:01+01:00" }),
  ).toEqual({ status: "duplicate", id: second.id });
  await expect(client.schedule({ ...request, version: 2 })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await client.publish(input)).status).toBe("published");
  expect(await client.get({ id: first.id })).toMatchObject({
    status: "cancelled",
    replacedById: second.id,
  });
  expect(await client.get({ id: second.id })).toMatchObject({
    status: "pending",
    version: 2,
    scheduleKey: step.scheduleKey,
  });
});

test("a send deadline includes equality and skip consumes no attempt", async () => {
  const original = await client.publish({ ...input, expiresAt: later(10) });
  clock.advance(10);
  expect(await db.messaging.deliverNext(send)).toEqual({
    status: "expired",
    tenantId: "a",
    messageId: original.id,
  });
  expect(await client.get({ id: original.id })).toMatchObject({ status: "expired", attempts: 0 });
  const { id } = await client.schedule(request);
  expect(await worker(() => ({ action: "skip", reason: "paid" })).deliverNext(send)).toEqual({
    status: "skipped",
    tenantId: "a",
    messageId: id,
  });
  expect(await client.get({ id })).toMatchObject({
    status: "skipped",
    attempts: 0,
    skipReason: "paid",
  });
});

test("unknown submissions require evidence, receipt changes never authorize a second send", async () => {
  const { id } = await client.publish(input);
  await db.messaging.deliverNext(async () => {
    throw new Error("private");
  });
  expect(await client.reconcile({ id, status: "sent", reference })).toEqual({ status: "recorded" });
  expect(await client.receipt({ reference, status: "read" })).toEqual({ status: "recorded" });
  expect(await client.receipt({ reference, status: "sent" })).toEqual({ status: "stale" });
  expect(await client.receipt({ reference, status: "read" })).toEqual({ status: "duplicate" });
  expect((await client.history({ id })).items.map((e) => e.type)).toEqual([
    "published",
    "sending",
    "unknown",
    "reconciled",
    "receipt",
  ]);
  expect(await db.messaging.deliverNext(send)).toEqual({ status: "idle" });
});

const followUp = { ...step, scheduleKey: "after", sendAt: later(3000) };
test("batches keep request order and a single stale or conflicting key aborts all changes", async () => {
  const pair = { ...scope, version: 2, messages: [step, followUp] };
  const first = await client.scheduleMany(pair);
  if (first.status !== "applied") throw new Error("Expected two schedules");
  const [a, b] = first.messages;
  expect(await client.scheduleMany({ ...pair, messages: [followUp, step] })).toEqual({
    status: "duplicate",
    messages: [
      { status: "duplicate", id: b!.id },
      { status: "duplicate", id: a!.id },
    ],
  });
  const extra = { ...step, scheduleKey: "additional" };
  await expect(
    client.scheduleMany({ ...pair, messages: [extra, { ...step, channel: "email" }] }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await client.scheduleMany({ ...pair, version: 1, messages: [extra, step] })).toEqual({
    status: "stale",
    id: a!.id,
  });
  expect((await client.list(scope)).items).toHaveLength(2);
  expect(await client.scheduleMany({ ...pair, messages: [extra, step] })).toMatchObject({
    status: "applied",
    messages: [{ status: "scheduled" }, { status: "duplicate", id: a!.id }],
  });
  await client.schedule({ ...request, version: 3 });
  expect(await client.get({ id: b!.id })).toMatchObject({ status: "pending" });
  expect((await client.cancel(scope)).cancelled).toBe(3);
  expect((await client.schedule({ ...request, version: 3 })).status).toBe("duplicate");
  expect(await db.messaging.deliverNext(send)).toEqual({ status: "idle" });
});

test("version scope includes recipient, subject and tenant, including large Unicode identifiers", async () => {
  const wide = "漢".repeat(255);
  const other = db.messaging.forTenant("b");
  const first = await client.schedule({ ...request, version: Number.MAX_SAFE_INTEGER });
  for (const change of [{ subject: "visit/43" }, { recipientId: "other" }]) {
    expect((await client.schedule({ ...request, ...change })).status).toBe("scheduled");
  }
  expect((await other.schedule(request)).status).toBe("scheduled");
  expect(
    (
      await db.messaging
        .forTenant(wide)
        .schedule({ ...request, recipientId: wide, subject: wide, scheduleKey: wide })
    ).status,
  ).toBe("scheduled");
  expect((await client.schedule(request)).status).toBe("stale");
  expect(await client.get({ id: first.id })).toMatchObject({ version: Number.MAX_SAFE_INTEGER });
  expect(await other.get({ id: first.id })).toBeNull();
  expect((await other.history({ id: first.id })).items).toEqual([]);
});

test("validates every item before scheduling and snapshots the input synchronously", async () => {
  for (const version of [0, -1, 1.1, NaN, 2 ** 53]) {
    await expect(client.schedule({ ...request, version })).rejects.toMatchObject(invalid);
  }
  for (const messages of [
    [],
    [step, step],
    Array(101).fill(step),
    [step, undefined],
    [{ ...step, send_at: initial }],
    [step, { ...followUp, expiresAt: later(3000) }],
  ]) {
    await expect(client.scheduleMany({ ...scope, version: 1, messages })).rejects.toMatchObject(
      invalid,
    );
  }
  for (const expiresAt of [
    "not-a-time",
    "2027-01-01",
    "2027-01-01T00:00:00.0004Z",
    new Date(NaN),
  ]) {
    await expect(client.publish({ ...input, expiresAt })).rejects.toMatchObject(invalid);
  }
  expect((await client.list(scope)).items).toEqual([]);
  const copy = structuredClone(followUp);
  const pending = client.scheduleMany({ ...scope, version: 1, messages: [copy] });
  copy.payload.visit = "other";
  copy.sendAt.setTime(0);
  await pending;
  expect((await client.scheduleMany({ ...scope, version: 1, messages: [followUp] })).status).toBe(
    "duplicate",
  );
});

test("deadline is immutable and applies before retry, never retroactively after submission", async () => {
  const { id } = await client.publish({ ...input, expiresAt: later(30000) });
  await expect(client.publish(input)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.messaging.deliverNext(async () => {
      throw new MessageNotSentError();
    }),
  ).toEqual({ status: "expired", tenantId: "a", messageId: id });
  expect(await client.get({ id })).toMatchObject({
    attempts: 1,
    lastErrorCode: "MESSAGE_NOT_SENT",
    nextAttemptAt: null,
  });
  const next = await client.schedule({ ...request, expiresAt: later(1) });
  expect(
    await db.messaging.deliverNext(async () => {
      clock.advance(1);
      return { reference };
    }),
  ).toEqual({ status: "done", tenantId: "a", messageId: next.id });
  expect(await client.get({ id: next.id })).toMatchObject({ status: "sent", reference });
});

test("deferrals preserve the initial due time and attempt budget and recheck the current policy", async () => {
  const { id } = await client.schedule({ ...request, expiresAt: later(60000) });
  const observed: number[] = [];
  const service = worker((d) => {
    observed.push(d.attempt);
    Reflect.set(d.payload, "visit", "edited");
    return observed.length === 1 ? { action: "defer", until: later(1000) } : { action: "send" };
  });
  expect(await service.deliverNext(send)).toEqual({
    status: "deferred",
    tenantId: "a",
    messageId: id,
  });
  expect(await client.get({ id })).toMatchObject({
    status: "pending",
    attempts: 0,
    sendAt: initial,
    nextAttemptAt: later(1000).toISOString(),
  });
  expect(await service.deliverNext(send)).toEqual({ status: "idle" });
  clock.advance(1000);
  expect(
    await service.deliverNext(async () => {
      throw new MessageNotSentError();
    }),
  ).toMatchObject({ status: "retry" });
  clock.advance(30000);
  const submitted: unknown[] = [];
  expect(
    await service.deliverNext(async (delivery) => {
      submitted.push(delivery.payload);
      return { reference };
    }),
  ).toMatchObject({ status: "done" });
  expect(submitted).toEqual([step.payload]);
  expect(observed).toEqual([1, 1, 2]);
  expect((await client.history({ id })).items.map((e) => e.type)).toEqual([
    "published",
    "checking",
    "deferred",
    "checking",
    "sending",
    "retry",
    "checking",
    "sending",
    "sent",
  ]);
});

test.each(["defer", "wait", "delay"] as const)(
  "expiry during %s cannot reach the sender",
  async (mode) => {
    const { id } = await client.publish({ ...input, expiresAt: later(10) });
    const service = createMessaging({
      clock,
      store: {
        ...db.store,
        async decide(...args) {
          const result = await db.store.decide(...args);
          if (mode === "delay") clock.advance(10);
          return result;
        },
      },
      canSend: () => {
        if (mode === "defer") return { action: "defer", until: later(10) };
        if (mode === "wait") clock.advance(10);
        return { action: "send" };
      },
    });
    expect(await service.deliverNext(send)).toEqual({
      status: "expired",
      tenantId: "a",
      messageId: id,
    });
    expect(await client.get({ id })).toMatchObject({ attempts: 0, reference: null });
  },
);

test("a broken eligibility check cannot send, spend retries or leak a host error", async () => {
  const { id } = await client.publish(input);
  await expect(
    worker(() => {
      throw new Error("private");
    }).deliverNext(send),
  ).rejects.toMatchObject({ code: "ELIGIBILITY_FAILED" });
  expect(await client.get({ id })).toMatchObject({ status: "checking", attempts: 0 });
  clock.advance(120000);
  expect(await db.messaging.deliverNext(send)).toEqual({ status: "idle" });
  await expect(
    worker(() => ({ action: "defer", until: clock.now() })).deliverNext(send),
  ).rejects.toMatchObject(invalid);
  clock.advance(120000);
  expect(await worker(() => ({ action: "send" })).deliverNext(send)).toEqual({
    status: "done",
    tenantId: "a",
    messageId: id,
  });
  expect(await client.get({ id })).toMatchObject({ attempts: 1 });
});

test("unknowns reconcile once and a provider binding cannot be stolen, even in a joined transaction", async () => {
  const first = await client.publish(input);
  expect(await client.reconcile({ id: first.id, status: "failed" })).toEqual({ status: "stale" });
  await db.messaging.deliverNext(send);
  const { id } = await client.schedule(request);
  await db.messaging.deliverNext(async () => {
    throw new Error();
  });
  await db.executor.transaction(async (tx) => {
    const joined = client.inTransaction(tx);
    await expect(joined.reconcile({ id, status: "sent", reference })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await joined.get({ id })).toMatchObject({ status: "unknown" });
    expect(await joined.reconcile({ id, status: "failed" })).toEqual({ status: "recorded" });
  });
  expect(await client.reconcile({ id, status: "failed" })).toEqual({ status: "duplicate" });
  expect(await client.reconcile({ id, status: "sent", reference })).toEqual({ status: "stale" });
  expect((await client.getByReference(reference))?.id).toBe(first.id);
  expect(await db.messaging.deliverNext(send)).toEqual({ status: "idle" });
});

test("receipt precedence is monotonic, scoped and independent of submission status", async () => {
  const { id } = await client.publish(input);
  const other = db.messaging.forTenant("b");
  expect(await client.receipt({ reference, status: "read" })).toEqual({ status: "unmatched" });
  await db.messaging.deliverNext(send);
  expect(await other.receipt({ reference, status: "read" })).toEqual({ status: "unmatched" });
  expect(await other.reconcile({ id, status: "failed" })).toEqual({ status: "unmatched" });
  expect(
    await client.receipt({ reference: { ...reference, mailbox: "wrong" }, status: "read" }),
  ).toEqual({ status: "unmatched" });
  for (const status of ["sent", "failed", "delivered", "read"] as const) {
    clock.advance(1);
    expect(await client.receipt({ reference, status })).toEqual({ status: "recorded" });
    expect(await client.receipt({ reference, status })).toEqual({ status: "duplicate" });
    expect(await client.getByReference(reference)).toMatchObject({
      status: "sent",
      receipt: { status, at: clock.now().toISOString() },
    });
  }
  expect(await client.receipt({ reference, status: "failed" })).toEqual({ status: "stale" });
  const first = await client.history({ id, limit: 3 });
  expect(first.items.map((x) => x.type)).toEqual(["published", "sending", "sent"]);
  const next = await client.history({ id, cursor: first.nextCursor });
  expect(next.items.map((x) => x.receipt)).toEqual(["sent", "failed", "delivered", "read"]);
  expect(next.nextCursor).toBeNull();
  await expect(other.history({ id, cursor: first.nextCursor })).rejects.toMatchObject(invalid);
  await expect(client.history({ id: "other", cursor: first.nextCursor })).rejects.toMatchObject(
    invalid,
  );
  expect(JSON.stringify([first, next])).not.toContain("payload");
});

test("an eligibility approval arriving at the timeout cannot authorize submission even before abort fires", async () => {
  const { id } = await client.publish(input);
  let elapsed = 0;
  const time = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const late = worker(() => {
      elapsed = 30_000;
      return { action: "send" };
    });
    await expect(late.deliverNext(send)).rejects.toMatchObject({ code: "ELIGIBILITY_FAILED" });
    expect(await client.get({ id })).toMatchObject({ status: "checking", attempts: 0 });
  } finally {
    time.mockRestore();
  }
});

test("a store that ignores the required check cannot bypass eligibility", async () => {
  await client.publish(input);
  const service = createMessaging({
    store: { ...db.store, claim: (token, now, lease) => db.store.claim(token, now, lease) },
    clock,
    canSend: () => ({ action: "skip", reason: "opted_out" }),
  });
  let sent = false;
  await expect(
    service.deliverNext(async () => {
      sent = true;
      return send();
    }),
  ).rejects.toMatchObject({ code: "ELIGIBILITY_FAILED" });
  expect(sent).toBe(false);
});

test("malformed reports, identifiers and history positions cannot change the delivery", async () => {
  const { id } = await client.publish(input);
  for (const bad of [
    { reference, status: "unknown" },
    { reference, status: "sent", topic: "bad" },
    { reference: { mailbox: "", providerId: "id" }, status: "read" },
  ]) {
    await expect(client.receipt(bad as never)).rejects.toMatchObject(invalid);
  }
  for (const bad of [
    { id, status: "pending" },
    { id, status: "sent" },
    { id, status: "failed", reference },
  ]) {
    await expect(client.reconcile(bad as never)).rejects.toMatchObject(invalid);
  }
  for (const bad of [
    { id, limit: 0 },
    { id, limit: 101 },
    { id, cursor: "invalid" },
    { id, after: "10" },
  ]) {
    await expect(client.history(bad as never)).rejects.toMatchObject(invalid);
  }
  await expect(client.get({ id: "" })).rejects.toMatchObject(invalid);
  expect(await client.get({ id: "missing" })).toBeNull();
  expect((await client.history({ id })).items).toHaveLength(1);
});

test("malformed eligibility actions never implicitly authorize a send", async () => {
  const { id } = await client.publish(input);
  for (const decision of [
    { action: "skip", reason: "" },
    { action: "send", until: later(1) },
    { action: "defer", until: "tomorrow" },
    { action: "accept" },
  ]) {
    await expect(worker(() => decision as never).deliverNext(send)).rejects.toMatchObject(invalid);
    expect(await client.get({ id })).toMatchObject({ status: "checking", attempts: 0 });
    clock.advance(120000);
  }
});

test("a full batch replays without extra events, and cancelling the subject clears every step", async () => {
  const messages = Array.from({ length: 100 }, (_, index) => ({
    ...step,
    scheduleKey: `step/${index}`,
  }));
  const batch = { ...scope, version: 1, messages };
  expect((await client.scheduleMany(batch)).status).toBe("applied");
  expect((await client.scheduleMany(batch)).status).toBe("duplicate");
  const page = await client.list({ ...scope, limit: 100 });
  expect(page.items).toHaveLength(100);
  expect(page.nextCursor).toBeNull();
  expect(await client.cancel(scope)).toEqual({ cancelled: 100 });
  const id = page.items[99]!.id;
  expect((await client.history({ id })).items.map((event) => event.type)).toEqual([
    "published",
    "cancelled",
  ]);
  expect(await db.messaging.deliverNext(send)).toEqual({ status: "idle" });
});

test("a stale check cannot override another worker's deferred retry or spend its attempt", async () => {
  const { id } = await client.schedule(request);
  const old = crypto.randomUUID();
  const fresh = crypto.randomUUID();
  await db.store.claim(old, clock.now(), 120000, true);
  clock.advance(120000);
  await db.store.claim(fresh, clock.now(), 120000, true);
  expect(await db.store.decide(old, { action: "send" }, clock)).toEqual({ status: "lease_lost" });
  expect(await db.store.decide(fresh, { action: "defer", until: later(125000) }, clock)).toEqual({
    status: "deferred",
  });
  expect(await db.store.decide(old, { action: "skip", reason: "obsolete" }, clock)).toEqual({
    status: "lease_lost",
  });
  expect(await client.get({ id })).toMatchObject({
    status: "pending",
    attempts: 0,
    nextAttemptAt: later(125000).toISOString(),
  });
});

test("a lost sending lease trumps the deadline and stays unknown until reconciled", async () => {
  const { id } = await client.schedule({ ...request, expiresAt: later(1000) });
  const token = crypto.randomUUID();
  await db.store.claim(token, clock.now(), 120000);
  clock.advance(120000);
  expect(await db.messaging.deliverNext(send)).toEqual({
    status: "failed",
    tenantId: "a",
    messageId: id,
    outcome: "unknown",
  });
  expect(await client.reconcile({ id, status: "sent", reference })).toEqual({ status: "recorded" });
  expect(
    await db.store.settle(
      token,
      { state: "pending", delayMs: 100, errorCode: "MESSAGE_NOT_SENT" },
      clock,
    ),
  ).toEqual({ status: "lease_lost" });
  expect(await client.get({ id })).toMatchObject({ status: "sent", attempts: 1, reference });
  expect((await client.history({ id })).items.map((e) => e.type)).toEqual([
    "published",
    "sending",
    "unknown",
    "reconciled",
  ]);
});

test("schedule cannot drop hidden deadlines or dispatch dates", async () => {
  const a = await client.schedule(
    Object.defineProperty({ ...request }, "sendAt", { value: later(200) }),
  );
  const b = await client.scheduleMany({
    ...scope,
    version: 1,
    messages: [
      Object.defineProperty({ ...step, scheduleKey: "another" }, "expiresAt", { value: initial }),
    ],
  });
  expect(b.status).toBe("applied");
  expect(await client.get({ id: a.id })).toMatchObject({ sendAt: later(200).toISOString() });
  expect((await db.messaging.deliverNext(send)).status).toBe("expired");
  expect((await db.messaging.deliverNext(send)).status).toBe("idle");
});

test("snapshot the batch membership before reading payloads", async () => {
  const messages = [
    {
      ...step,
      get payload() {
        messages.length = 1;
        return { visit: "42" };
      },
    },
    followUp,
  ];
  await client.scheduleMany({ ...scope, version: 1, messages });
  expect((await client.list(scope)).items).toHaveLength(2);
});

test("policy configuration cannot silently disable checks", () => {
  for (const config of [{ canSend: undefined }, { canSnd: () => false }]) {
    expect(() => createMessaging({ store: db.store, ...config } as never)).toThrow(
      expect.objectContaining(invalid),
    );
  }
});

test("an unreadable eligibility decision fails privately", async () => {
  await client.publish(input);
  await expect(
    worker(() => ({
      get action(): "send" {
        throw new Error("private");
      },
    })).deliverNext(send),
  ).rejects.toMatchObject({ code: "ELIGIBILITY_FAILED" });
});

test("reading a decision or reference counts towards its timeout", async () => {
  await client.publish(input);
  let elapsed = 0;
  const t = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  try {
    const slow = worker(() => ({
      get action(): "send" {
        elapsed += 30000;
        return "send";
      },
    }));
    await expect(slow.deliverNext(send)).rejects.toMatchObject({ code: "ELIGIBILITY_FAILED" });
    clock.advance(120000);
    const fresh = worker(() => ({ action: "send" }));
    expect(
      await fresh.deliverNext(async () => ({
        get reference() {
          elapsed += 30000;
          return reference;
        },
      })),
    ).toMatchObject({ status: "failed", outcome: "unknown" });
  } finally {
    t.mockRestore();
  }
});

test("only elapsed time after the database decision counts against its remaining window", async () => {
  const { id } = await client.publish({ ...input, expiresAt: later(100) });
  const service = createMessaging({
    clock,
    store: {
      ...db.store,
      async decide(...args) {
        clock.advance(60);
        return db.store.decide(...args);
      },
    },
    canSend: () => ({ action: "send" }),
  });
  expect(await service.deliverNext(send)).toMatchObject({
    status: "done",
    tenantId: "a",
    messageId: id,
  });
});
