import { PermanentFailure } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  ChannelUnavailableError,
  channelSender,
  createMessaging,
  MessageNotSentError,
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
