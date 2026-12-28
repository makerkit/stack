import { PermanentFailure } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  ChannelUnavailableError,
  channelSender,
  createMessaging,
  MessageNotSentError,
  MessageRejectedError,
} from "../src/index.ts";
import type { MessagingClient, MessageDelivery } from "../src/index.ts";
import { createTestMessaging, type TestMessaging } from "../src/testing.ts";

const initial = "2027-01-01T00:00:00.000Z";
const clock = fakeClock(initial);
const later = (ms: number) => new Date(Date.parse(initial) + ms);
const scope = { recipientId: "patient", subject: "visit/1" };
const content = { topic: "reminder", payload: { visit: "1" } };
const channels = ["chat", "sms", "email"] as const;
const publication = { ...scope, ...content, key: "reminder", channels };
const schedule = { ...scope, ...content, scheduleKey: "first", channels, version: 1 };
const reference = { mailbox: "demo", providerId: "1" };
const accepted = async () => ({ reference });
const unavailable = async (): Promise<never> => {
  throw new ChannelUnavailableError();
};
const invalid = { code: "INVALID_INPUT" };
let db: TestMessaging;
let client: MessagingClient;
beforeAll(async () => {
  db = await createTestMessaging({ clock });
  client = db.messaging.forTenant("a");
});
afterEach(async () => {
  vi.restoreAllMocks();
  clock.set(initial);
  await db.executor.query("DELETE FROM messaging.message", []);
});
afterAll(async () => db.close());
const limited = (maxMessages = 1) =>
  createMessaging({ store: db.store, clock, frequencyLimit: { maxMessages, windowMs: 60000 } });

test("one message retains identity, channel keys are stable across local retries and distinct across routes", async () => {
  const { id } = await client.publish(publication);
  const attempts: MessageDelivery[] = [];
  const send = channelSender({
    chat: async (d) => {
      attempts.push(d);
      throw new ChannelUnavailableError();
    },
    sms: async (d) => {
      attempts.push(d);
      if (d.channelAttempt === 1) throw new MessageNotSentError();
      return accepted();
    },
    email: unavailable,
  });
  const service = limited();
  expect((await service.deliverNext(send)).status).toBe("fallback");
  expect(await client.publish(publication)).toEqual({ status: "duplicate", id });
  await expect(
    client.publish({ ...publication, channels: ["sms", "email"] }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await service.deliverNext(send)).status).toBe("retry");
  clock.advance(30000);
  expect((await service.deliverNext(send)).status).toBe("done");
  expect(attempts.map((d) => [d.channel, d.attempt, d.channelAttempt])).toEqual([
    ["chat", 1, 1],
    ["sms", 2, 1],
    ["sms", 3, 2],
  ]);
  expect(attempts[0]!.idempotencyKey).not.toBe(attempts[1]!.idempotencyKey);
  expect(attempts[1]!.idempotencyKey).toBe(attempts[2]!.idempotencyKey);
  expect(await client.getByReference(reference)).toMatchObject({
    id,
    channel: "sms",
    channels,
    attempts: 3,
    status: "sent",
  });
  expect(
    (await client.history({ id })).items
      .filter((e) => e.type === "sending")
      .map((e) => [e.channel, e.channelAttempt]),
  ).toEqual([
    ["chat", 1],
    ["sms", 1],
    ["sms", 2],
  ]);
  await client.receipt({ reference, status: "failed" });
  expect(await service.deliverNext(send)).toEqual({ status: "idle" });
});

test("fallback rechecks consent on each channel, including in a versioned batch", async () => {
  const { id } = await client.schedule(schedule);
  const checks: string[] = [];
  const service = createMessaging({
    clock,
    store: db.store,
    canSend: (d) => {
      checks.push(d.channel);
      return d.channel === "chat"
        ? { action: "send" }
        : { action: "skip", reason: "no_sms_consent" };
    },
  });
  expect((await service.deliverNext(unavailable)).status).toBe("fallback");
  const replay = await client.scheduleMany({
    ...scope,
    version: 1,
    messages: [{ ...content, channels, scheduleKey: "first" }],
  });
  expect(replay).toEqual({ status: "duplicate", messages: [{ status: "duplicate", id }] });
  expect((await service.deliverNext(accepted)).status).toBe("skipped");
  expect(checks).toEqual(["chat", "sms"]);
  expect(await client.get({ id })).toMatchObject({
    status: "skipped",
    channel: "sms",
    attempts: 1,
  });
});

test("an update that changes no delivery state adds no history", async () => {
  const { id } = await client.publish(publication);
  await db.executor.query("UPDATE messaging.message SET payload = '{}'::jsonb WHERE id = $1", [id]);
  expect((await client.history({ id })).items.map((e) => e.type)).toEqual(["published"]);
});

test("the last unavailable channel is terminal and each advance is recorded", async () => {
  const { id } = await client.publish(publication);
  for (const status of ["fallback", "fallback", "failed"])
    expect((await db.messaging.deliverNext(unavailable)).status).toBe(status);
  expect(await client.get({ id })).toMatchObject({
    status: "failed",
    channel: "email",
    attempts: 3,
    lastErrorCode: "CHANNEL_UNAVAILABLE",
  });
  expect(
    (await client.history({ id })).items
      .filter((e) => e.type === "fallback")
      .map((e) => [e.channel, e.reason]),
  ).toEqual([
    ["sms", "CHANNEL_UNAVAILABLE"],
    ["email", "CHANNEL_UNAVAILABLE"],
  ]);
  expect(await db.messaging.deliverNext(unavailable)).toEqual({ status: "idle" });
});

test.each(["unknown", "timeout", "invalid_reference", "permanent", "missing_route"])(
  "no fallback for %s",
  async (mode) => {
    const { id } = await client.publish(publication);
    const timer = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timer.signal);
    const sender =
      mode === "missing_route"
        ? channelSender({ sms: accepted })
        : async () => {
            if (mode === "timeout") {
              timer.abort();
              throw new ChannelUnavailableError();
            }
            if (mode === "permanent") throw new PermanentFailure();
            if (mode === "invalid_reference")
              return { reference: { mailbox: "bad", providerId: "" } };
            throw new Error("unknown");
          };
    const outcome = mode === "permanent" || mode === "missing_route" ? "failed" : "unknown";
    expect(await db.messaging.deliverNext(sender)).toMatchObject({ status: "failed", outcome });
    expect(await client.get({ id })).toMatchObject({
      status: outcome,
      attempts: 1,
      channel: "chat",
    });
    expect(await db.messaging.deliverNext(accepted)).toEqual({ status: "idle" });
  },
);

test("expiry and cancellation prevent a second channel submission", async () => {
  const { id } = await client.publish({ ...publication, expiresAt: later(1) });
  expect(
    (
      await db.messaging.deliverNext(async () => {
        clock.advance(1);
        return unavailable();
      })
    ).status,
  ).toBe("expired");
  expect(await client.get({ id })).toMatchObject({
    status: "expired",
    channel: "chat",
    attempts: 1,
  });
  const next = await client.schedule(schedule);
  await db.messaging.deliverNext(unavailable);
  expect(await client.cancel({ id: next.id })).toEqual({ cancelled: 1 });
  expect(await db.messaging.deliverNext(accepted)).toEqual({ status: "idle" });
});

test("route validation preserves order, enforces exclusivity and snapshots caller arrays", async () => {
  for (const bad of [
    { channels: [] },
    { channel: "sms", channels: ["chat"] },
    { channels: ["sms", "sms"] },
    { channels: [""] },
    { channels: Array.from({ length: 11 }, (_, i) => String(i)) },
    { channels: "sms" },
  ]) {
    await expect(client.publish({ ...publication, ...bad } as never)).rejects.toMatchObject(
      invalid,
    );
    await expect(client.schedule({ ...schedule, ...bad } as never)).rejects.toMatchObject(invalid);
  }
  const list: [string, string] = ["sms", "chat"];
  const promise = client.publish({ ...publication, channels: list });
  list.reverse();
  const { id } = await promise;
  expect(await client.get({ id })).toMatchObject({ channel: "sms", channels: ["sms", "chat"] });
  await expect(client.publish({ ...publication, channels: list })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const original = await client.publish({ ...scope, ...content, key: "single", channel: "sms" });
  expect(await client.publish({ ...publication, key: "single", channels: ["sms"] })).toEqual({
    status: "duplicate",
    id: original.id,
  });
});

test("rolling cap uses the oldest of the most recent admissions, including unknown across channels", async () => {
  const service = limited(2);
  await client.publish(publication);
  await service.deliverNext(accepted);
  clock.advance(100);
  await client.publish({ ...publication, key: "second", channels: ["email"] });
  await service.deliverNext(async () => {
    throw new Error();
  });
  clock.advance(500);
  const { id } = await client.schedule(schedule);
  expect(await service.deliverNext(accepted)).toMatchObject({ status: "deferred", messageId: id });
  expect(await client.get({ id })).toMatchObject({
    status: "pending",
    attempts: 0,
    nextAttemptAt: later(60000).toISOString(),
  });
  expect((await client.history({ id })).items.at(-1)).toMatchObject({
    type: "deferred",
    reason: "FREQUENCY_LIMIT",
  });
  clock.advance(59400);
  expect(
    (await service.deliverNext(async () => ({ reference: { ...reference, providerId: "3" } })))
      .status,
  ).toBe("done");
});

test("limits respect deadlines and isolate tenants, unknowns occupy capacity until resolved", async () => {
  const service = limited();
  const { id } = await client.publish(publication);
  await service.deliverNext(async () => {
    throw new Error();
  });
  const expired = await client.schedule({ ...schedule, expiresAt: later(60000) });
  expect((await service.deliverNext(accepted)).status).toBe("expired");
  expect((await client.history({ id: expired.id })).items.at(-1)).toMatchObject({
    reason: "FREQUENCY_LIMIT",
    attempts: 0,
  });
  await service.forTenant("b").publish(publication);
  expect(await service.deliverNext(accepted)).toMatchObject({ status: "done", tenantId: "b" });
  await client.reconcile({ id, status: "failed" });
  await client.publish({ ...publication, key: "other" });
  expect((await service.deliverNext(accepted)).status).toBe("done");
});

test("workers without a host check cannot promote an abandoned consent check using frequency admission", async () => {
  await client.publish(publication);
  await db.store.claim(crypto.randomUUID(), clock.now(), 120000, true);
  clock.advance(120000);
  expect(await limited().deliverNext(accepted)).toEqual({ status: "idle" });
});

test("invalid limits and sender maps fail before work is claimed", () => {
  for (const frequencyLimit of [
    undefined,
    null,
    {},
    { maxMessages: 0, windowMs: 1 },
    { maxMessages: 1, windowMs: -1 },
    { maxMessages: 1, windowMs: Infinity },
    { maxMessages: 1, windowMs: 1, extra: true },
  ]) {
    expect(() => createMessaging({ store: db.store, frequencyLimit } as never)).toThrow(
      expect.objectContaining(invalid),
    );
  }
  for (const map of [{}, { sms: null }, null])
    expect(() => channelSender(map as never)).toThrow(expect.objectContaining(invalid));
});

test("coded rejections stop fallback, release capacity and keep the provider code", async () => {
  const { id } = await client.publish(publication);
  const worker = limited();
  expect(
    await worker.deliverNext(async () => {
      throw new MessageRejectedError("131047");
    }),
  ).toMatchObject({ status: "failed", outcome: "failed" });
  expect(await client.get({ id })).toMatchObject({
    status: "failed",
    lastErrorCode: "PROVIDER_131047",
  });
  expect((await client.history({ id })).items.at(-1)?.reason).toBe("PROVIDER_131047");
  await client.publish({ ...publication, key: "next" });
  expect((await worker.deliverNext(accepted)).status).toBe("done");
  expect((await client.list({ status: "failed" })).items.map((row) => row.id)).toEqual([id]);
});

test("recovery lists expired sending leases without touching checking or another tenant", async () => {
  const { id } = await client.publish(publication);
  await db.store.claim("crash", clock.now(), 120000);
  await client.publish({ ...publication, subject: "other", key: "other" });
  await db.store.claim("checking", clock.now(), 120000, true);
  expect((await client.list({ status: "unknown" })).items).toEqual([]);
  clock.advance(120000);
  expect((await client.list({ status: "unknown" })).items).toMatchObject([
    { id, status: "unknown", lastErrorCode: "LEASE_EXPIRED" },
  ]);
  expect((await db.messaging.forTenant("b").list({ status: "unknown" })).items).toEqual([]);
  expect(await client.reconcile({ id, status: "sent", reference })).toEqual({ status: "recorded" });
  expect((await client.list({ status: "unknown" })).items).toEqual([]);
});

test("recovery pagination covers failed receipts, scopes the cursor and leaves cancellation subject-bound", async () => {
  const { id } = await client.publish(publication);
  await db.messaging.deliverNext(accepted);
  await client.receipt({ reference, status: "failed" });
  const second = await client.publish({ ...publication, subject: "other", key: "second" });
  await db.messaging.deliverNext(async () => {
    throw new MessageRejectedError("invalid.recipient-2");
  });
  const first = await client.list({ status: "failed", limit: 1 });
  expect(first.nextCursor).toBeTruthy();
  const next = await client.list({ status: "failed", cursor: first.nextCursor });
  expect(new Set([...first.items, ...next.items].map((r) => r.id))).toEqual(
    new Set([id, second.id]),
  );
  expect(
    (await client.list({ status: "failed", subject: publication.subject })).items,
  ).toMatchObject([{ id, status: "sent", receipt: { status: "failed" } }]);
  expect((await client.get({ id: second.id }))?.lastErrorCode).toBe("PROVIDER_invalid.recipient-2");
  await expect(client.list({ status: "unknown", cursor: first.nextCursor })).rejects.toMatchObject(
    invalid,
  );
  await expect(
    db.messaging.forTenant("b").list({ status: "failed", cursor: first.nextCursor }),
  ).rejects.toMatchObject(invalid);
  await expect(client.cancel({ status: "failed" } as never)).rejects.toMatchObject(invalid);
  for (const query of [
    {},
    { status: "other" },
    { subject: undefined, status: "unknown" },
    { subject: "abc", status: undefined },
  ]) {
    await expect(client.list(query as never)).rejects.toMatchObject(invalid);
  }
  await client.receipt({ reference, status: "delivered" });
  expect((await client.list({ status: "failed" })).items).toMatchObject([{ id: second.id }]);
});

test("bad provider details preserve rejection while unbranded errors remain unknown", async () => {
  for (const [key, error, code] of [
    ["bad", new MessageRejectedError("raw\nprivate content"), "PROVIDER_REJECTED"],
    [
      "spoof",
      { name: "MessageRejectedError", code: "MESSAGE_REJECTED", providerCode: "404" },
      "SEND_FAILED",
    ],
  ] as const) {
    const { id } = await client.publish({ ...publication, key });
    await db.messaging.deliverNext(async () => {
      throw error;
    });
    expect(await client.get({ id })).toMatchObject({
      lastErrorCode: code,
      status: key === "bad" ? "failed" : "unknown",
    });
  }
});

test("the adapter cannot widen cancellation into a tenant scan while waiting for the subject lock", async () => {
  const { id } = await client.publish(publication);
  const filter = { subject: "other" } as { subject?: string };
  const pending = db.store.cancel("a", filter as { subject: string }, clock);
  delete filter.subject;
  expect(await pending).toEqual({ cancelled: 0 });
  await expect(db.store.cancel("a", {} as never, clock)).rejects.toMatchObject(invalid);
  expect((await client.get({ id }))?.status).toBe("pending");
});

test("a hidden recovery filter cannot turn into a bulk cancellation", async () => {
  const { id } = await client.publish(publication);
  const filter = Object.defineProperty({ subject: scope.subject }, "status", { value: "failed" });
  expect((await client.list(filter)).items).toEqual([]);
  await expect(client.cancel(filter)).rejects.toMatchObject(invalid);
  expect((await client.get({ id }))?.status).toBe("pending");
});

test("reading a selector cannot erase the recipient from a cancellation or list", async () => {
  const { id } = await client.publish(publication);
  const selector = () => ({
    get subject() {
      Reflect.deleteProperty(this, "recipientId");
      return scope.subject;
    },
    recipientId: "other",
  });
  await expect(client.list(selector())).rejects.toMatchObject(invalid);
  await expect(client.cancel(selector())).rejects.toMatchObject(invalid);
  expect((await client.get({ id }))?.status).toBe("pending");
});

test("direct store lists require valid selectors and snapshot them before waiting for a session", async () => {
  await client.publish(publication);
  for (const input of [{}, { status: "typo" }, { status: "failed", recipient: "other" }]) {
    await expect(db.store.list("a", input as never, 10, null)).rejects.toMatchObject(invalid);
  }
  await db.executor.transaction(async (tx) => {
    const filter = { status: "failed" as const };
    const pending = db.store.inTransaction(tx).list("a", filter, 101, null);
    Reflect.deleteProperty(filter, "status");
    expect(await pending).toEqual([]);
  });
});

test("an unreadable code on a definite rejection still frees capacity", async () => {
  const { id } = await client.publish(publication);
  const worker = limited();
  await worker.deliverNext(async () => {
    throw Object.defineProperty(new MessageRejectedError("404"), "providerCode", {
      get() {
        throw Error("private");
      },
    });
  });
  expect(await client.get({ id })).toMatchObject({
    status: "failed",
    lastErrorCode: "PROVIDER_REJECTED",
  });
  await client.publish({ ...publication, key: "next" });
  expect((await worker.deliverNext(accepted)).status).toBe("done");
});

test.each(["PROVIDER_bad code", "PROVIDER_"] as const)(
  "direct settlement preserves a definite refusal with malformed code %s",
  async (errorCode) => {
    const { id } = await client.publish(publication);
    await db.store.claim("token", clock.now(), 120000);
    await db.store.settle("token", { state: "failed", errorCode }, clock);
    expect(await client.get({ id })).toMatchObject({
      status: "failed",
      lastErrorCode: "PROVIDER_REJECTED",
    });
    expect((await client.history({ id })).items.at(-1)?.reason).toBe("PROVIDER_REJECTED");
  },
);

test("direct settlement cannot change an unknown submission into a retry while waiting on storage", async () => {
  const { id } = await client.publish(publication);
  await db.store.claim("token", clock.now(), 120000);
  const uncertain = { state: "unknown", errorCode: "SEND_FAILED" } as const;
  const pending = db.store.settle("token", uncertain, clock);
  Object.assign(uncertain, { state: "pending", errorCode: "MESSAGE_NOT_SENT", delayMs: 0 });
  await pending;
  expect(await client.get({ id })).toMatchObject({
    status: "unknown",
    lastErrorCode: "SEND_FAILED",
  });
  expect((await db.messaging.deliverNext(accepted)).status).toBe("idle");
});

test("direct settlement keeps the accepted provider binding while awaiting storage", async () => {
  const { id } = await client.publish(publication);
  await db.store.claim("token", clock.now(), 120000);
  const binding = { ...reference };
  const pending = db.store.settle("token", { state: "sent", reference: binding }, clock);
  binding.providerId = "different";
  await pending;
  expect((await client.get({ id }))?.reference).toEqual(reference);
});
