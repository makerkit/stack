import { defaultRetryPolicy, encodeCursor, PermanentFailure } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  createMessaging,
  isMessageNotSentError,
  isMessagingError,
  MessageNotSentError,
} from "../src/index.ts";
import type {
  MessageDelivery,
  MessageInput,
  MessagingClient,
  MessagingService,
} from "../src/index.ts";
import { postgresMessagingStore } from "../src/postgres.ts";
import { createTestMessaging } from "../src/testing.ts";
import type { TestMessaging } from "../src/testing.ts";

const initial = "2026-01-01T00:00:00.000Z";
const clock = fakeClock(initial);
const subject = "appointment/42";
const topic = "reminder";
const reminder = {
  recipientId: "patient",
  key: "appointment/42/v1",
  subject,
  topic,
  channel: "whatsapp",
  payload: { appointmentId: "42", details: { version: 1, tags: ["a", "b"] } },
} satisfies MessageInput;
const reference = { mailbox: "whatsapp/north", providerId: "provider/1" };
const accepted = async () => ({ reference });
const invalid = { code: "INVALID_INPUT" };

let db: TestMessaging;
let messaging: MessagingService;
let north: MessagingClient;
let south: MessagingClient;

beforeAll(async () => {
  db = await createTestMessaging({ schema: "MessageTests", clock });
  messaging = db.messaging;
  north = messaging.forTenant("north");
  south = messaging.forTenant("south");
});

afterEach(async () => {
  vi.restoreAllMocks();
  clock.set(initial);
  await db.executor.query('DELETE FROM "MessageTests".message', []);
});

afterAll(async () => db.close());

test("the same key replays by normalized time and JSON content, including after dispatch", async () => {
  const sendAt = new Date("2026-01-01T01:00:00.123Z");
  const payload = structuredClone(reminder.payload);
  const pending = north.publish({ ...reminder, sendAt, payload });
  sendAt.setTime(0);
  payload.details.version = 2;
  const { id } = await pending;
  const replay = {
    ...reminder,
    sendAt: "2026-01-01T02:00:00.123+01:00",
    payload: { details: { tags: ["a", "b"], version: 1 }, appointmentId: "42" },
  };
  expect(await north.publish(replay)).toEqual({ status: "duplicate", id });
  clock.advance(3_600_122);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  clock.advance(1);
  expect(await messaging.deliverNext(accepted)).toEqual({
    status: "done",
    tenantId: "north",
    messageId: id,
  });
  expect(await north.publish(replay)).toEqual({ status: "duplicate", id });
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  const summary = await north.getByReference(reference);
  expect(summary).toEqual({
    id,
    key: reminder.key,
    scheduleKey: null,
    version: null,
    expiresAt: null,
    skipReason: null,
    replacedById: null,
    receipt: null,
    nextAttemptAt: null,
    recipientId: reminder.recipientId,
    subject,
    topic,
    channel: reminder.channel,
    channels: [reminder.channel],
    sendAt: "2026-01-01T01:00:00.123Z",
    attempts: 1,
    status: "sent",
    reference,
    lastErrorCode: null,
  });
  expect(await north.list({ subject })).toEqual({ items: [summary], nextCursor: null });
});

test("changing any immutable request field conflicts while omission stays immediate", async () => {
  const { id } = await north.publish(reminder);
  clock.advance(1000);
  expect(await north.publish(reminder)).toEqual({ id, status: "duplicate" });
  for (const change of [
    { sendAt: initial },
    { channel: "sms" },
    { subject: "another" },
    { topic: "other" },
    { payload: { ...reminder.payload, details: { tags: ["b", "a"], version: 1 } } },
  ]) {
    await expect(north.publish({ ...reminder, ...change })).rejects.toSatisfy((error) =>
      isMessagingError(error, "CONFLICT"),
    );
  }
  expect(await north.publish({ ...reminder, recipientId: "second" })).toMatchObject({
    status: "published",
  });
  expect(await south.publish(reminder)).toMatchObject({ status: "published" });
});

test("pages with identical times are stable, filtered and omit payloads", async () => {
  const ids = [];
  for (const key of ["1", "2", "3"]) ids.push((await north.publish({ ...reminder, key })).id);
  await north.publish({ ...reminder, key: "4", topic: "notice" });
  await north.publish({ ...reminder, key: "5", recipientId: "other" });
  await north.publish({ ...reminder, key: "6", subject: "other" });
  await south.publish(reminder);
  const query = { subject, recipientId: reminder.recipientId, topics: [topic], limit: 2 } as const;
  const first = await north.list(query);
  expect(first.items).toHaveLength(2);
  expect(first.items[0]).not.toHaveProperty("payload");
  const next = await north.list({ ...query, cursor: first.nextCursor });
  expect(next.nextCursor).toBeNull();
  expect([...first.items, ...next.items].map((item) => item.id)).toEqual(ids.sort().reverse());
});

test("cancellation narrows by tenant, subject, recipient and topic and spends the key", async () => {
  const { id } = await north.publish(reminder);
  await north.publish({ ...reminder, key: "notice", topic: "notice" });
  await north.publish({ ...reminder, key: "other", subject: "other" });
  await north.publish({ ...reminder, recipientId: "other" });
  await south.publish(reminder);
  expect(await south.cancel({ id })).toEqual({ cancelled: 0 });
  expect(await north.cancel({ subject, topics: [topic], recipientId: "patient" })).toEqual({
    cancelled: 1,
  });
  expect(await north.cancel({ id })).toEqual({ cancelled: 0 });
  expect(await north.publish(reminder)).toEqual({ status: "duplicate", id });
  expect(await north.cancel({ subject })).toEqual({ cancelled: 2 });
  expect(await north.cancel({ subject: "other" })).toEqual({ cancelled: 1 });
  expect((await south.list({ subject })).items[0]?.status).toBe("pending");
  expect((await north.list({ subject })).items.every((item) => item.status === "cancelled")).toBe(
    true,
  );
});

test("replaying a transactional replacement preserves the new message and rollback restores the original", async () => {
  const { id } = await north.publish(reminder);
  const replace = async (abort: boolean) =>
    db.executor.transaction(async (tx) => {
      const joined = north.inTransaction(tx);
      await joined.cancel({ id });
      const replacement = await joined.publish({ ...reminder, key: "appointment/42/v2" });
      if (abort) throw new Error("abort");
      return replacement;
    });
  await expect(replace(true)).rejects.toThrow("abort");
  expect((await north.list({ subject })).items).toMatchObject([{ id, status: "pending" }]);
  const replacement = await replace(false);
  expect(await replace(false)).toEqual({ status: "duplicate", id: replacement.id });
  expect(await messaging.deliverNext(accepted)).toEqual({
    status: "done",
    tenantId: "north",
    messageId: replacement.id,
  });
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("root and transaction executors cannot be confused at either boundary", async () => {
  expect(() => north.inTransaction(db.executor)).toThrowError(
    expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
  );
  const wrappedRoot = north.inTransaction({
    query: (sql, params) => db.executor.query(sql, params),
  });
  const refusal = { code: "TRANSACTION_REQUIRED" };
  await expect(wrappedRoot.publish(reminder)).rejects.toMatchObject(refusal);
  await expect(wrappedRoot.cancel({ subject })).rejects.toMatchObject(refusal);
  await expect(wrappedRoot.list({ subject })).rejects.toMatchObject(refusal);
  await expect(wrappedRoot.getByReference(reference)).rejects.toMatchObject(refusal);
  await db.executor.transaction(async (tx) => {
    await north.inTransaction(tx).publish(reminder);
    for (const store of [db.store.inTransaction(tx), postgresMessagingStore(tx)]) {
      await expect(createMessaging({ store }).deliverNext(accepted)).rejects.toMatchObject({
        code: "ROOT_STORE_REQUIRED",
      });
    }
  });
  expect((await north.list({ subject })).items[0]?.attempts).toBe(0);
});

test("only a pre-submission error retries and the provider key and scheduled time stay stable", async () => {
  const { id } = await north.publish(reminder);
  const attempts: MessageDelivery[] = [];
  const result = await messaging.deliverNext(async (delivery) => {
    attempts.push(delivery);
    throw new MessageNotSentError("private detail");
  });
  expect(result).toEqual({ status: "retry", tenantId: "north", messageId: id });
  expect((await north.list({ subject })).items).toMatchObject([
    {
      status: "pending",
      sendAt: initial,
      lastErrorCode: "MESSAGE_NOT_SENT",
      attempts: 1,
    },
  ]);
  clock.advance(29_999);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  clock.advance(1);
  const retried = await messaging.deliverNext(async (delivery) => {
    attempts.push(delivery);
    return { reference };
  });
  expect(retried).toEqual({ status: "done", tenantId: "north", messageId: id });
  expect(attempts[0]).toMatchObject({
    tenantId: "north",
    recipientId: "patient",
    payload: reminder.payload,
    id,
    subject,
    channel: reminder.channel,
    topic,
    attempt: 1,
  });
  expect(attempts[1]).toEqual({ ...attempts[0], attempt: 2, channelAttempt: 2 });
  expect(await north.getByReference(reference)).toMatchObject({
    attempts: 2,
    sendAt: initial,
    lastErrorCode: null,
  });
});

test("even a delayed retry can be cancelled", async () => {
  const { id } = await north.publish(reminder);
  await messaging.deliverNext(async () => {
    throw new MessageNotSentError();
  });
  expect(await north.cancel({ id })).toEqual({ cancelled: 1 });
  clock.advance(100_000);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  expect((await north.list({ subject })).items).toMatchObject([
    { status: "cancelled", attempts: 1 },
  ]);
});

test("a sender exhausting a custom retry schedule ends failed with no final resend", async () => {
  const delay = 30 * 86_400_000;
  const retry = { ...defaultRetryPolicy, maxAttempts: 2, initialDelayMs: delay, maxDelayMs: delay };
  const service = createMessaging({ store: db.store, retry, clock });
  retry.maxAttempts = 100;
  const { id } = await north.publish(reminder);
  const unavailable = async () => {
    throw new MessageNotSentError();
  };
  expect(await service.deliverNext(unavailable)).toMatchObject({ status: "retry" });
  clock.advance(delay - 1);
  expect(await service.deliverNext(unavailable)).toEqual({ status: "idle" });
  clock.advance(1);
  expect(await service.deliverNext(unavailable)).toEqual({
    status: "failed",
    outcome: "failed",
    tenantId: "north",
    messageId: id,
  });
  clock.advance(delay);
  expect(await service.deliverNext(accepted)).toEqual({ status: "idle" });
  expect((await north.list({ subject })).items).toMatchObject([{ status: "failed", attempts: 2 }]);
});

test.each([
  ["failed", "PERMANENT_FAILURE", new PermanentFailure("private")],
  ["unknown", "SEND_FAILED", new Error("private")],
  ["unknown", "SEND_FAILED", { name: "MessageNotSentError", code: "MESSAGE_NOT_SENT" }],
] as const)("terminal outcome %s for %s", async (outcome, lastErrorCode, error) => {
  const { id } = await north.publish(reminder);
  const step = await messaging.deliverNext(async () => {
    throw error;
  });
  expect(step).toEqual({ status: "failed", outcome, tenantId: "north", messageId: id });
  clock.advance(86400000);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  const history = await north.list({ subject });
  expect(history.items).toMatchObject([{ status: outcome, lastErrorCode, attempts: 1 }]);
  expect(JSON.stringify(history)).not.toContain("private");
});

test("timeout beats a late retry marker even if the sender ignores the signal", async () => {
  const { id } = await north.publish(reminder);
  const timer = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timer.signal);
  const outstanding = Promise.withResolvers<{ reference: typeof reference }>();
  const step = await messaging.deliverNext(async () => {
    timer.abort();
    return outstanding.promise;
  });
  expect(step).toEqual({ status: "failed", outcome: "unknown", tenantId: "north", messageId: id });
  outstanding.reject(new MessageNotSentError());
  clock.advance(120_000);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  expect((await north.list({ subject })).items[0]?.lastErrorCode).toBe("TIMEOUT");
});

test("expired claims close without another attempt, even without a competing worker", async () => {
  const { id } = await north.publish(reminder);
  const step = await messaging.deliverNext(async () => {
    clock.advance(120_000);
    throw new MessageNotSentError();
  });
  expect(step).toEqual({ status: "lease_lost", tenantId: "north", messageId: id });
  expect(await messaging.deliverNext(accepted)).toEqual({
    status: "failed",
    outcome: "unknown",
    tenantId: "north",
    messageId: id,
  });
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  expect((await north.list({ subject })).items).toMatchObject([
    { status: "unknown", attempts: 1, lastErrorCode: "LEASE_EXPIRED" },
  ]);
});

test("invalid receipts after submission cannot become retries", async () => {
  for (const result of [
    { reference: { ...reference, providerId: "" } },
    {
      get reference(): never {
        throw new MessageNotSentError();
      },
    },
  ]) {
    const { id } = await north.publish({ ...reminder, key: crypto.randomUUID() });
    const step = await messaging.deliverNext(async () => result);
    expect(step).toEqual({
      status: "failed",
      outcome: "unknown",
      tenantId: "north",
      messageId: id,
    });
  }
  expect(
    (await north.list({ subject })).items.every(
      (item) => item.lastErrorCode === "INVALID_REFERENCE",
    ),
  ).toBe(true);
});

test("a reused provider ID is valid across tenants and mailboxes, never within both", async () => {
  const { id } = await north.publish(reminder);
  await messaging.deliverNext(accepted);
  expect(await south.getByReference(reference)).toBeNull();
  const second = await south.publish(reminder);
  expect(await messaging.deliverNext(accepted)).toMatchObject({ status: "done" });
  expect(await south.getByReference(reference)).toMatchObject({ id: second.id });
  await north.publish({ ...reminder, key: "2" });
  const other = await messaging.deliverNext(async () => ({
    reference: { ...reference, mailbox: "other" },
  }));
  expect(other.status).toBe("done");
  const collision = await north.publish({ ...reminder, key: "3" });
  expect(await messaging.deliverNext(accepted)).toEqual({
    status: "failed",
    outcome: "unknown",
    tenantId: "north",
    messageId: collision.id,
  });
  expect(await north.getByReference(reference)).toMatchObject({ id });
  expect((await north.list({ subject })).items).toContainEqual(
    expect.objectContaining({
      id: collision.id,
      status: "unknown",
      lastErrorCode: "REFERENCE_CONFLICT",
      reference: null,
    }),
  );
});

test("invalid cancellation selectors cannot accidentally cancel an entire subject", async () => {
  await north.publish(reminder);
  for (const input of [
    null,
    {},
    { topics: [topic] },
    { subject, id: "1" },
    { subject, topics: [] },
    { subject, topics: [""] },
    { subject, topics: [topic, undefined] },
    { subject, recipientId: null },
    { subject, topics: undefined },
    { subject, recipientId: undefined },
    { subject, topic },
    { subject, limit: 1 },
    { id: "" },
  ]) {
    await expect(north.cancel(input as never)).rejects.toMatchObject(invalid);
  }
  expect((await north.list({ subject })).items[0]?.status).toBe("pending");
});

test("bad JSON and instants are refused before storing work", async () => {
  const cycle: Record<string, unknown> = {};
  cycle["cycle"] = cycle;
  for (const payload of [
    cycle,
    null,
    [],
    new Date(),
    { missing: undefined },
    { big: 1n },
    { huge: Infinity },
    { nested: [NaN] },
    { value: "\0" },
    { "\udfff": true },
    { a: "🌐".repeat(16_384) },
    { shared: Array.from({ length: 65_536 }) },
  ]) {
    await expect(north.publish({ ...reminder, payload: payload as never })).rejects.toMatchObject(
      invalid,
    );
  }
  for (const sendAt of [
    null,
    0,
    new Date(NaN),
    "2026-01-01T10:00",
    "2026-02-30T00:00Z",
    "2026-01-01T00:00:00.1234Z",
    "9999-12-31T23:59:59-12:00",
  ]) {
    await expect(north.publish({ ...reminder, sendAt: sendAt as never })).rejects.toMatchObject(
      invalid,
    );
  }
  expect((await north.list({ subject })).items).toHaveLength(0);
});

test("invalid public inputs and policies fail before claiming or listing", async () => {
  expect(isMessageNotSentError(new MessageNotSentError())).toBe(true);
  expect(() => messaging.forTenant("")).toThrowError(expect.objectContaining(invalid));
  for (const field of ["recipientId", "subject", "topic", "channel", "key"]) {
    await expect(north.publish({ ...reminder, [field]: "\0" })).rejects.toMatchObject(invalid);
  }
  for (const change of [
    { maxAttempts: 2_147_483_648 },
    { multiplier: NaN },
    { initialDelayMs: -1 },
  ]) {
    expect(() =>
      createMessaging({ store: db.store, retry: { ...defaultRetryPolicy, ...change } }),
    ).toThrowError(expect.objectContaining(invalid));
  }
  for (const cursor of [
    "?",
    encodeCursor({ sendAt: "2026-02-30T12:00:00.000Z", id: "1" }),
    encodeCursor({ sendAt: initial, id: "" }),
  ]) {
    await expect(north.list({ subject, cursor })).rejects.toMatchObject(invalid);
  }
  for (const limit of [0, -1, 101, 1.5])
    await expect(north.list({ subject, limit })).rejects.toMatchObject(invalid);
  await expect(north.getByReference({ ...reference, mailbox: "" })).rejects.toMatchObject(invalid);
  await north.publish(reminder);
  await expect(messaging.deliverNext(null as never)).rejects.toMatchObject(invalid);
  expect((await north.list({ subject })).items[0]?.attempts).toBe(0);
});

test("the UTF-8 payload limit includes JSON punctuation and admits exactly 64 KiB", async () => {
  const payload = { a: "🌐".repeat((65_536 - 8) / 4) };
  const { id } = await north.publish({ ...reminder, payload });
  await expect(
    north.publish({ ...reminder, payload: { a: payload.a + "a" } }),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "payload", reason: "too_large" },
  });
  expect((await north.list({ subject })).items).toMatchObject([{ id }]);
});

test("a timeout takes precedence even if a stalled event loop delays the abort event", async () => {
  const { id } = await north.publish(reminder);
  let elapsed = 0;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const step = await messaging.deliverNext(async () => {
    elapsed += 30_000;
    throw new MessageNotSentError();
  });
  expect(step).toEqual({ status: "failed", outcome: "unknown", tenantId: "north", messageId: id });
  expect((await north.list({ subject })).items).toMatchObject([
    { status: "unknown", lastErrorCode: "TIMEOUT" },
  ]);
  clock.advance(30_000);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("an unreadable sender error stays private and closes as unknown", async () => {
  const { id } = await north.publish(reminder);
  const step = await messaging.deliverNext(async () => {
    throw new Proxy(new Error(), {
      get() {
        throw new Error("private sender detail");
      },
    });
  });
  expect(step).toEqual({ status: "failed", outcome: "unknown", tenantId: "north", messageId: id });
  expect((await north.list({ subject })).items).toMatchObject([
    { status: "unknown", lastErrorCode: "SEND_FAILED" },
  ]);
});

test("a misspelled schedule cannot trigger immediate delivery", async () => {
  const misscheduled = { ...reminder, send_at: "2030-01-01T00:00:00Z" };
  await expect(north.publish(misscheduled)).rejects.toMatchObject(invalid);
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("an unknown selector cannot silently broaden a history query", async () => {
  await north.publish(reminder);
  const misfiltered = { subject, recipient: "other" };
  await expect(north.list(misfiltered)).rejects.toMatchObject(invalid);
});

test("an explicitly missing schedule cannot accidentally submit an immediate send", async () => {
  await expect(north.publish({ ...reminder, sendAt: undefined } as never)).rejects.toMatchObject(
    invalid,
  );
  expect(await messaging.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("a synchronous sender failure at abort settles once without an unhandled rejection", async () => {
  const { id } = await north.publish(reminder);
  const timer = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timer.signal);
  const step = await messaging.deliverNext(() => {
    timer.abort();
    throw new MessageNotSentError();
  });
  expect(step).toEqual({ status: "failed", outcome: "unknown", tenantId: "north", messageId: id });
  expect((await north.list({ subject })).items[0]?.lastErrorCode).toBe("TIMEOUT");
});
