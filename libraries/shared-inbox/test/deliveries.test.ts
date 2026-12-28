import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createSharedInbox } from "../src/index.ts";
import type { CommandResult, ProviderReceipt, SharedInboxClient } from "../src/index.ts";
import { postgresSharedInboxStore } from "../src/postgres.ts";
import { createTestSharedInbox } from "../src/testing.ts";
import type { TestSharedInbox } from "../src/testing.ts";

const clock = fakeClock("2026-06-01T09:00:00.000Z");
const worker = { actorId: "worker" };
const blocked = { actorId: "blocked" };
const error = { code: "UNREACHABLE", message: "Recipient unavailable" };
const provider = (providerId: string, mailbox = "support") => ({ mailbox, providerId });
const reply = (conversationId: string) => ({
  conversationId,
  actorId: "agent",
  key: "reply",
  type: "reply" as const,
  expectedRevision: 0,
  conversationRevision: 0,
  body: "On it.",
});
const missing = { code: "NOT_FOUND" };
const invalid = { code: "INVALID_INPUT" };

let harness: TestSharedInbox;
let inbox: SharedInboxClient;
beforeAll(async () => {
  harness = await createTestSharedInbox({
    clock,
    managedDeliveries: true,
    deliveryLeaseMs: 1000,
    authorize: ({ actor, operation }) =>
      operation !== "deliver" || actor.actorId !== blocked.actorId,
    authorizeConversation: ({ actor }) => (actor.actorId === "no-read" ? "denied" : "staff"),
    isOutboundReply: ({ authorId, actorId }) => authorId === "bot" && actorId !== "unattested",
  });
  inbox = harness.inbox.forTenant("tenant");
});
afterAll(() => harness.close());

function appended(result: CommandResult) {
  if (result.status !== "applied" || !result.messageId) throw new Error("Expected a new message");
  return result.messageId;
}

async function queued(conversationId: string, client = inbox) {
  const actor = { ...worker, conversationId };
  await client.open(actor, { type: "case", id: conversationId });
  const messageId = appended(await client.execute(reply(conversationId)));
  const jobKey = harness.replies.find((job) => job.messageId === messageId)?.jobKey;
  if (!jobKey) throw new Error("No managed job");
  return { actor, messageId, jobKey };
}

async function sending(id: string) {
  const job = await queued(id);
  const claim = await inbox.deliveries.claim(job.actor, job);
  if (claim.status !== "claimed") throw new Error("Expected claimed");
  return { ...job, claim };
}

test("claim is exclusive, scoped and fenced, and settlement can be repeated after a lost response", async () => {
  const { actor, messageId, jobKey, claim } = await sending("settle");
  const api = inbox.deliveries;
  expect(claim).toMatchObject({ revision: 1, idempotencyKey: jobKey });
  const sendingRow = await api.get(actor, messageId);
  expect(sendingRow).toMatchObject({ status: "sending", leaseExpiresAt: claim.expiresAt });
  expect(sendingRow).not.toHaveProperty("token");
  expect(await api.claim(actor, { messageId })).toEqual({ status: "in_flight" });
  const outcome = { status: "sent", reference: provider("settle") } as const;
  for (const change of [
    { token: "other" },
    { tenantId: "other" },
    { conversationId: "other" },
    { revision: 0 },
    { idempotencyKey: "other" },
    { expiresAt: "2027-07-24T00:00:00.000Z" },
  ]) {
    expect(await api.settle(actor, { ...claim, ...change }, outcome)).toEqual({ status: "stale" });
  }
  expect(await api.settle(actor, claim, outcome)).toEqual({ status: "recorded" });
  expect(await api.settle(actor, claim, outcome)).toEqual({ status: "duplicate" });
  expect(await api.settle(actor, claim, { status: "failed" })).toEqual({ status: "stale" });
  expect(await api.claim(actor, { messageId })).toEqual({ status: "settled", outcome: "sent" });
  expect(await api.get(actor, messageId)).toMatchObject({
    ...outcome,
    leaseExpiresAt: null,
    revision: 2,
  });
});

test("a rollbackable host transaction cannot give a sender an uncommitted claim", async () => {
  const job = await queued("host");
  await harness.executor.transaction(async (tx) => {
    await expect(inbox.inTransaction(tx).deliveries.claim(job.actor, job)).rejects.toMatchObject(
      invalid,
    );
  });
  expect((await inbox.deliveries.get(job.actor, job.messageId))?.status).toBe("queued");
});

test("at the exact lease deadline a crashed send becomes unknown, including without a competing poll", async () => {
  const { actor, messageId, claim } = await sending("expiry");
  const api = inbox.deliveries;
  clock.advance(999);
  expect((await api.get(actor, messageId))?.status).toBe("sending");
  clock.advance(1);
  expect(await api.get(actor, messageId)).toMatchObject({
    status: "unknown",
    error: { code: "LEASE_EXPIRED" },
    revision: 2,
    leaseExpiresAt: null,
  });
  const sent = { status: "sent", reference: provider("expiry") } as const;
  expect(await api.settle(actor, claim, sent)).toEqual({ status: "stale" });
  expect(await api.claim(actor, { messageId })).toEqual({ status: "settled", outcome: "unknown" });
  expect(await api.retry(actor, { messageId, expectedRevision: 2 })).toEqual({ status: "stale" });
  const decision = { messageId, expectedRevision: 2, ...sent };
  expect(await api.reconcile(actor, decision)).toEqual({ status: "recorded" });
  expect(await api.reconcile(actor, decision)).toEqual({ status: "duplicate" });
  expect(await api.get(actor, messageId)).toMatchObject({ ...sent, error: null, revision: 3 });
});

test("a confirmed failed reconciliation preserves its binding and creates exactly one new job on retry", async () => {
  const { actor, messageId, claim, jobKey } = await sending("retry");
  const api = inbox.deliveries;
  const reference = provider("retry");
  await api.settle(actor, claim, { status: "unknown", reference, error });
  const failure = { messageId, expectedRevision: 2, status: "failed", error } as const;
  await expect(
    api.reconcile(actor, { ...failure, reference: provider("replacement") }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await api.reconcile(actor, failure)).toEqual({ status: "recorded" });
  expect(await api.reconcile(actor, failure)).toEqual({ status: "duplicate" });
  expect(await api.get(actor, messageId)).toMatchObject({ status: "failed", error, reference });
  const retry = { messageId, expectedRevision: 3 };
  expect(await api.retry(actor, { ...retry, expectedRevision: 1 })).toEqual({ status: "stale" });
  expect(await api.retry(actor, retry)).toEqual({ status: "queued" });
  expect(await api.retry(actor, retry)).toEqual({ status: "duplicate" });
  expect(await api.get(actor, messageId)).toMatchObject({
    attempt: 2,
    revision: 4,
    status: "queued",
    error: null,
    receipt: null,
    reference: null,
  });
  const jobs = harness.replies.filter((job) => job.messageId === messageId);
  expect(jobs).toHaveLength(2);
  expect(jobs[1]?.jobKey).not.toBe(jobKey);
  expect(await api.claim(actor, { messageId, jobKey })).toEqual({ status: "stale" });
  expect(await api.settle(actor, claim, { status: "failed" })).toEqual({ status: "stale" });
  const next = await api.claim(actor, { messageId });
  if (next.status !== "claimed") throw new Error("Expected a new claim");
  expect(next.idempotencyKey).toBe(jobs[1]?.jobKey);
  await expect(api.settle(actor, next, { status: "sent", reference })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(await api.settle(actor, next, { status: "sent", reference: provider("retry2") })).toEqual({
    status: "recorded",
  });
  expect(await api.receipt(worker, { status: "read", reference })).toEqual({ status: "recorded" });
  expect(await api.get(actor, messageId)).toMatchObject({
    status: "sent",
    revision: 6,
    receipt: null,
  });
});

test("verified receipts are monotone, distinct from submission, and scoped by tenant and mailbox", async () => {
  const { actor, messageId, claim } = await sending("receipt");
  const api = inbox.deliveries;
  const reference = provider("receipt");
  const read = { status: "read", reference } as const;
  expect(await api.receipt(worker, read)).toEqual({ status: "unmatched" });
  await api.settle(actor, claim, { status: "sent", reference });
  expect(await api.receipt(blocked, read)).toEqual({ status: "unmatched" });
  expect(await api.receipt(worker, { ...read, reference: provider("receipt", "second") })).toEqual({
    status: "unmatched",
  });
  const other = harness.inbox.forTenant("other");
  expect(await other.deliveries.receipt(worker, read)).toEqual({ status: "unmatched" });
  expect(await api.receipt(worker, { status: "sent", reference })).toEqual({ status: "recorded" });
  const failed = { status: "failed", reference, error } as const;
  expect(await api.receipt(worker, failed)).toEqual({ status: "recorded" });
  expect(await api.get(actor, messageId)).toMatchObject({
    status: "sent",
    error: null,
    receipt: failed,
    revision: 4,
  });
  expect(await api.receipt(worker, { status: "delivered", reference })).toEqual({
    status: "recorded",
  });
  expect(await api.retry(actor, { messageId, expectedRevision: 5 })).toEqual({ status: "stale" });
  expect(await api.receipt(worker, failed)).toEqual({ status: "stale" });
  expect(await api.receipt(worker, read)).toEqual({ status: "recorded" });
  expect(await api.receipt(worker, read)).toEqual({ status: "duplicate" });
  for (const status of ["sent", "delivered", "failed"] as const) {
    expect(await api.receipt(worker, { status, reference })).toEqual({ status: "stale" });
  }
  for (const [client, mailbox] of [
    [inbox, "second"],
    [other, "support"],
  ] as const) {
    const next = await queued("another", client);
    const otherClaim = await client.deliveries.claim(next.actor, next);
    if (otherClaim.status !== "claimed") throw new Error("Expected claim");
    const different = provider("receipt", mailbox);
    await client.deliveries.settle(next.actor, otherClaim, {
      status: "unknown",
      reference: different,
      error,
    });
    expect(
      await client.deliveries.receipt(worker, { status: "read", reference: different }),
    ).toEqual({ status: "recorded" });
    expect(await client.deliveries.get(next.actor, next.messageId)).toMatchObject({
      status: "sent",
      error: null,
      receipt: { status: "read" },
    });
  }
  expect(await api.get(actor, messageId)).toMatchObject({ receipt: read, revision: 6 });
});

test("pre-sent replies require both permissions, replay their disposition, and roll back on ID collisions", async () => {
  const command = {
    ...reply("external"),
    delivery: { status: "sent", reference: provider("external") } as const,
  };
  await inbox.open(command, { type: "case", id: "external" });
  await expect(inbox.execute({ ...command, ...blocked })).rejects.toMatchObject(missing);
  const result = await inbox.execute(command);
  const messageId = appended(result);
  expect((await inbox.execute(command)).status).toBe("duplicate");
  expect((await inbox.execute(reply("external"))).status).toBe("key_conflict");
  expect(
    (
      await inbox.execute({
        ...command,
        delivery: { status: "sent", reference: provider("other") },
      })
    ).status,
  ).toBe("key_conflict");
  expect(await inbox.deliveries.get(command, messageId)).toMatchObject(command.delivery);
  expect(await inbox.deliveries.receipt(worker, { ...command.delivery, status: "read" })).toEqual({
    status: "recorded",
  });
  await expect(
    inbox.execute({ ...command, key: "another", conversationRevision: 1, expectedRevision: 1 }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await inbox.get(command))?.revision).toBe(1);
  expect((await harness.conversations.forTenant("tenant").page(command))?.items).toHaveLength(1);
  expect(harness.replies.filter((job) => job.conversationId === "external")).toEqual([]);
});

test("recordSent requires an attested standalone outbound message and never takes over a queued reply", async () => {
  const api = inbox.deliveries;
  const { actor, messageId } = await queued("import");
  const conversations = harness.conversations.forTenant("tenant");
  const reference = provider("import");
  await expect(api.recordSent(actor, { messageId, reference })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  const incoming = appended(
    await inbox.execute({
      ...actor,
      actorId: "bot",
      type: "receive",
      key: "incoming",
      body: "Hello",
    }),
  );
  await expect(api.recordSent(actor, { messageId: incoming, reference })).rejects.toMatchObject(
    missing,
  );

  async function direct(author: string, visibility: "shared" | "staff") {
    const result = await conversations.append({
      ...actor,
      actorId: author,
      key: author + visibility,
      body: "Answer",
      visibility,
    });
    if (result.status !== "appended") throw new Error("Expected append");
    return result.messageId;
  }

  for (const id of [await direct("customer", "shared"), await direct("bot", "staff")]) {
    await expect(api.recordSent(actor, { messageId: id, reference })).rejects.toMatchObject(
      missing,
    );
  }
  const input = { messageId: await direct("bot", "shared"), reference };
  await expect(
    api.recordSent({ ...actor, conversationId: "another" }, input),
  ).rejects.toMatchObject(missing);
  expect(await api.recordSent(actor, input)).toEqual({ status: "recorded" });
  expect(await api.recordSent(actor, input)).toEqual({ status: "duplicate" });
  for (const actorId of ["no-read", "unattested"]) {
    await expect(api.recordSent({ ...actor, actorId }, input)).rejects.toMatchObject(missing);
  }
  await expect(
    api.recordSent(actor, { ...input, reference: provider("other") }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await api.get(actor, input.messageId))?.status).toBe("sent");
  expect(harness.replies.filter((job) => job.messageId === input.messageId)).toEqual([]);
  await api.receipt(worker, { reference, status: "failed" });
  expect(await api.retry(actor, { messageId: input.messageId, expectedRevision: 1 })).toEqual({
    status: "queued",
  });
  expect(await api.recordSent(actor, input)).toEqual({ status: "duplicate" });
  await expect(
    api.recordSent(actor, { ...input, reference: provider("wrong-import") }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(harness.replies.filter((job) => job.messageId === input.messageId)).toHaveLength(1);
});

test("legacy and managed rows can drain together without crossing the claim boundary", async () => {
  const legacy = createSharedInbox({
    conversations: harness.conversations,
    store: postgresSharedInboxStore(harness.executor),
    authorize: () => true,
    async enqueueReply() {},
  }).forTenant("tenant");
  const { actor, messageId } = await queued("managed");
  const report = { messageId, expectedRevision: 0, status: "sent" } as const;
  expect(await legacy.delivery(actor, messageId)).toBeNull();
  await expect(legacy.reportDelivery(actor, report)).rejects.toMatchObject(missing);
  await expect(inbox.reportDelivery(actor, report)).rejects.toMatchObject(missing);
  await expect(legacy.deliveries.claim(actor, { messageId })).rejects.toMatchObject(invalid);
  expect((await legacy.execute(reply("managed"))).status).toBe("duplicate");
  const rolledBack = appended(
    await legacy.execute({
      ...reply("managed"),
      key: "after-rollback",
      conversationRevision: 1,
      expectedRevision: 1,
    }),
  );
  expect((await inbox.delivery(actor, rolledBack))?.status).toBe("queued");
  expect(await inbox.deliveries.get(actor, rolledBack)).toBeNull();
  const claim = await inbox.deliveries.claim(actor, { messageId });
  if (claim.status !== "claimed") throw new Error("Expected original managed job");
  const reference = provider("managed");
  expect(await inbox.deliveries.settle(actor, claim, { status: "sent", reference })).toEqual({
    status: "recorded",
  });
  expect(await inbox.deliveries.receipt(actor, { status: "delivered", reference })).toEqual({
    status: "recorded",
  });
  expect((await inbox.delivery(actor, rolledBack))?.status).toBe("queued");
  const old = reply("legacy");
  await legacy.open(old, { type: "case", id: "legacy" });
  await expect(
    legacy.execute({ ...old, delivery: { status: "sent", reference: provider("legacy") } }),
  ).rejects.toMatchObject(invalid);
  const legacyMessage = appended(await legacy.execute(old));
  await expect(inbox.deliveries.claim(old, { messageId: legacyMessage })).rejects.toMatchObject(
    missing,
  );
  expect(await inbox.reportDelivery(old, { ...report, messageId: legacyMessage })).toEqual({
    status: "recorded",
  });
  expect((await legacy.delivery(old, legacyMessage))?.status).toBe("sent");
});

test("unauthorized and malformed operations cannot alter a managed attempt", async () => {
  const { actor, messageId, claim } = await sending("refused");
  const api = inbox.deliveries;
  const denied = { ...actor, ...blocked };
  expect(await api.get(denied, messageId)).toBeNull();
  const reference = provider("invalid");
  const revision = { messageId, expectedRevision: 1 };
  for (const refusal of [
    api.claim(denied, { messageId }),
    api.settle(denied, claim, { status: "failed" }),
    api.reconcile(denied, { ...revision, status: "failed" }),
    api.retry(denied, revision),
    api.recordSent(denied, { messageId, reference }),
  ])
    await expect(refusal).rejects.toMatchObject(missing);
  const malformed: unknown[] = [
    { status: "read", reference, error },
    { status: "sent" },
    { status: "unknown", reference },
    { status: "failed", reference, error: { ...error, message: 3 } },
    { status: "failed", reference, error: { ...error, message: null } },
    { status: "sent", reference: { mailbox: "", providerId: "id" } },
  ];
  for (const event of malformed) {
    await expect(api.receipt(worker, event as ProviderReceipt)).rejects.toMatchObject(invalid);
  }
  await expect(api.settle(actor, claim, { status: "sent" } as never)).rejects.toMatchObject(
    invalid,
  );
  await expect(
    api.reconcile(actor, { ...revision, status: "unknown" } as never),
  ).rejects.toMatchObject(invalid);
  await expect(api.retry(actor, { messageId, expectedRevision: 0.5 })).rejects.toMatchObject(
    invalid,
  );
  expect(await api.get(actor, messageId)).toMatchObject({ status: "sending", revision: 1 });
});

test("an approved draft enters the same managed workflow and a replay cannot enqueue twice", async () => {
  const actor = { actorId: "reviewer", conversationId: "draft" };
  await inbox.open(actor, { type: "case", id: "draft" });
  const draft = { ...reply("draft"), type: "propose" as const };
  expect((await inbox.execute(draft)).status).toBe("applied");
  const approval = {
    ...actor,
    type: "approve",
    key: "review",
    expectedRevision: 1,
    draftId: draft.key,
  } as const;
  const messageId = appended(await inbox.execute(approval));
  expect((await inbox.execute(approval)).status).toBe("duplicate");
  const jobs = harness.replies.filter((job) => job.messageId === messageId);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.jobKey).toBeTruthy();
  expect(await inbox.delivery(actor, messageId)).toBeNull();
  expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
    status: "queued",
    revision: 0,
  });
});

test("managed delivery settings reject invalid values before a job can be queued", () => {
  const options = {
    conversations: harness.conversations,
    store: postgresSharedInboxStore(harness.executor, { managedDeliveries: true }),
    authorize: () => true,
    async enqueueReply() {},
  };
  for (const deliveryLeaseMs of [0, -1, 1.5, 2147483648, NaN]) {
    expect(() => createSharedInbox({ ...options, deliveryLeaseMs })).toThrow(
      expect.objectContaining(invalid),
    );
  }
  expect(() =>
    postgresSharedInboxStore(harness.executor, { managedDeliveries: "yes" as never }),
  ).toThrow(expect.objectContaining(invalid));
});

test("the tenth attempt supersedes all earlier attempts and accepts its own job", async () => {
  const { actor, messageId } = await queued("many-retries");
  const api = inbox.deliveries;
  for (let attempt = 1; attempt < 10; attempt++) {
    const claim = await api.claim(actor, { messageId });
    if (claim.status !== "claimed") throw new Error("Expected claim");
    await api.settle(actor, claim, { status: "failed" });
    expect(await api.retry(actor, { messageId, expectedRevision: claim.revision + 1 })).toEqual({
      status: "queued",
    });
  }
  const job = harness.replies.filter((entry) => entry.messageId === messageId).at(-1);
  if (!job?.jobKey) throw new Error("Expected job");
  expect(await api.get(actor, messageId)).toMatchObject({ attempt: 10, status: "queued" });
  expect(await api.claim(actor, job)).toMatchObject({
    status: "claimed",
    idempotencyKey: job.jobKey,
  });
});

test("out-of-order acceptance preserves explicit retry without replacing the failed delivery receipt", async () => {
  const { actor, messageId, claim } = await sending("late-acceptance");
  const api = inbox.deliveries;
  const reference = provider("late-acceptance");
  const failed = { status: "failed", reference, error } as const;
  await api.settle(actor, claim, failed);
  await api.receipt(worker, failed);
  expect(await api.receipt(worker, { status: "sent", reference })).toEqual({ status: "recorded" });
  expect(await api.get(actor, messageId)).toMatchObject({
    status: "sent",
    error: null,
    receipt: failed,
    revision: 4,
  });
  expect(await api.receipt(worker, { status: "sent", reference })).toEqual({ status: "stale" });
  expect(await api.retry(actor, { messageId, expectedRevision: 4 })).toEqual({ status: "queued" });
});

test("a missing queued job key cannot silently fall back to an unfenced manual claim", async () => {
  const { actor, messageId } = await queued("job-key");
  const api = inbox.deliveries;
  await expect(api.claim(actor, { messageId, jobKey: undefined } as never)).rejects.toMatchObject(
    invalid,
  );
  expect(await api.claim(actor, { messageId, jobKey: "other" })).toEqual({ status: "stale" });
  expect(await api.claim(actor, { messageId })).toMatchObject({ status: "claimed" });
});

test("only the settlement that established the current submission outcome can be replayed", async () => {
  const api = inbox.deliveries;
  for (const source of ["receipt", "reconcile"]) {
    const { actor, messageId, claim } = await sending("superseded-" + source);
    const reference = provider("superseded-" + source);
    const uncertain = { status: "unknown", reference, error } as const;
    const accepted = { status: "sent", reference } as const;
    await api.settle(actor, claim, uncertain);
    expect(await api.settle(actor, claim, uncertain)).toEqual({ status: "duplicate" });
    if (source === "receipt") {
      await api.receipt(worker, { status: "read", reference });
    } else {
      await api.reconcile(actor, { ...accepted, messageId, expectedRevision: 2 });
    }
    expect(await api.settle(actor, claim, uncertain)).toEqual({ status: "stale" });
    expect(await api.settle(actor, claim, accepted)).toEqual({ status: "stale" });
  }
  const { actor, claim } = await sending("unchanged");
  const accepted = { status: "sent", reference: provider("unchanged") } as const;
  await api.settle(actor, claim, accepted);
  await api.receipt(worker, { ...accepted, status: "read" });
  expect(await api.settle(actor, claim, accepted)).toEqual({ status: "duplicate" });
});

test("malformed settlement credentials fail validation before any lease change", async () => {
  const { actor, claim, messageId } = await sending("malformed-claim");
  for (const malformed of [
    { expiresAt: "later" },
    { expiresAt: undefined },
    { tenantId: "" },
    { conversationId: null },
    { idempotencyKey: "" },
  ]) {
    await expect(
      inbox.deliveries.settle(actor, { ...claim, ...malformed } as never, { status: "failed" }),
    ).rejects.toMatchObject(invalid);
  }
  expect(await inbox.deliveries.get(actor, messageId)).toMatchObject({
    status: "sending",
    revision: 1,
  });
});

test("normalizes multiline errors and keeps codes without detail", async () => {
  const { actor, claim, messageId } = await sending("unicode-error");
  const api = inbox.deliveries;
  await api.settle(actor, claim, {
    status: "unknown",
    error: { code: "400", message: " a\u2028b\u2029c\r\n\u0000d " },
  });
  expect((await api.get(actor, messageId))?.error).toEqual({ code: "400", message: "a b c d" });
  await api.reconcile(actor, {
    status: "failed",
    messageId,
    expectedRevision: 2,
    error: { code: "400", message: " " },
  });
  expect((await api.get(actor, messageId))?.error).toEqual({ code: "400" });
});

test("explicit invalid sent dispositions cannot fall through to the outbound queue", async () => {
  const command = reply("invalid-import");
  await inbox.open(command, { type: "case", id: "invalid-import" });
  await expect(inbox.execute({ ...command, delivery: undefined } as never)).rejects.toMatchObject(
    invalid,
  );
  expect((await inbox.get(command))?.revision).toBe(0);
  expect(harness.replies.filter((job) => job.conversationId === command.conversationId)).toEqual(
    [],
  );
});

test("a failed receipt permits a fenced retry until a late read cancels it", async () => {
  const { actor, messageId, claim } = await sending("accepted-failure");
  const api = inbox.deliveries;
  const reference = provider("accepted-failure");
  await api.settle(actor, claim, { status: "sent", reference });
  await api.receipt(worker, { reference, status: "failed", error: { code: "131047" } });
  expect(await api.get(actor, messageId)).toMatchObject({
    status: "sent",
    receipt: { error: { code: "131047" } },
  });
  const retry = { messageId, expectedRevision: 3 };
  expect(await api.retry(actor, retry)).toEqual({ status: "queued" });
  expect(await api.retry(actor, retry)).toEqual({ status: "duplicate" });
  const job = harness.replies.filter((r) => r.messageId === messageId).at(-1)!;
  expect(await api.receipt(worker, { reference, status: "delivered" })).toEqual({
    status: "recorded",
  });
  expect(await api.receipt(worker, { reference, status: "read" })).toEqual({ status: "recorded" });
  expect(await api.receipt(worker, { reference, status: "read" })).toEqual({ status: "duplicate" });
  expect(await api.claim(actor, job)).toEqual({ status: "settled", outcome: "cancelled" });
  expect(await api.get(actor, messageId)).toMatchObject({ status: "cancelled", attempt: 2 });
});

test("provider details are bounded and safe to persist even at a surrogate boundary", async () => {
  const { actor, claim, messageId } = await sending("dirty-error");
  const api = inbox.deliveries;
  const outcome = {
    status: "failed",
    error: { code: "400", message: "\n\u0000" + "x".repeat(999) + "😀\r\n" },
  } as const;
  expect(await api.settle(actor, claim, outcome)).toEqual({ status: "recorded" });
  expect(await api.settle(actor, claim, outcome)).toEqual({ status: "duplicate" });
  expect((await api.get(actor, messageId))?.error).toEqual({
    code: "400",
    message: "x".repeat(999),
  });
});

test("tenant reconciliation sees expired sends before another poll and hides credentials", async () => {
  const scope = harness.inbox.forTenant("recovery");
  const api = scope.deliveries;
  const a = await queued("a", scope),
    b = await queued("b", scope);
  for (const job of [a, b]) await api.claim(job.actor, job);
  expect((await api.list(worker, { status: "unknown" })).items).toEqual([]);
  clock.advance(1000);
  const first = await api.list(worker, { status: "unknown", limit: 1 });
  expect(first.items[0]).toMatchObject({ messageId: a.messageId, revision: 2, status: "unknown" });
  expect(first.items[0]).not.toHaveProperty("token");
  expect(first.items[0]).not.toHaveProperty("jobKey");
  expect(first.nextCursor).toBeTruthy();
  expect(
    (await api.list(worker, { status: "unknown", cursor: first.nextCursor })).items.map(
      (r) => r.messageId,
    ),
  ).toEqual([b.messageId]);
  expect((await api.list(blocked, { status: "unknown" })).items).toEqual([]);
  expect(
    await api.reconcile(a.actor, { messageId: a.messageId, expectedRevision: 2, status: "failed" }),
  ).toEqual({ status: "recorded" });
  expect((await api.list(worker, { status: "failed" })).items.map((r) => r.messageId)).toEqual([
    a.messageId,
  ]);
  await api.retry(a.actor, { messageId: a.messageId, expectedRevision: 3 });
  expect((await api.list(worker, { status: "failed" })).items).toEqual([]);
});

test("resend permission cannot claim, settle, reconcile or forge receipts", async () => {
  const tenantId = "permissions";
  const job = await queued("permissions", harness.inbox.forTenant(tenantId));
  const { actor, messageId } = job;
  const api = harness.inbox.forTenant(tenantId).deliveries;
  const lease = await api.claim(actor, job);
  if (lease.status !== "claimed") throw new Error("Missing lease");
  const staff = createSharedInbox({
    store: postgresSharedInboxStore(harness.executor, { managedDeliveries: true }),
    conversations: harness.conversations,
    clock,
    authorize(request) {
      return request.operation === "deliver" && ["get", "list", "retry"].includes(request.method);
    },
    enqueueReply: async () => {},
  }).forTenant(tenantId).deliveries;
  await expect(staff.settle(actor, lease, { status: "failed" })).rejects.toMatchObject(missing);
  const reference = provider("permissions");
  await api.settle(actor, lease, { status: "sent", reference });
  expect(await staff.receipt(worker, { status: "failed", reference })).toEqual({
    status: "unmatched",
  });
  await api.receipt(worker, {
    status: "failed",
    reference,
    error: { code: "403", message: "invalid\nrecipient" },
  });
  const page = await staff.list(worker, { status: "failed" });
  expect(page.items).toMatchObject([
    { messageId, receipt: { error: { code: "403", message: "invalid recipient" } } },
  ]);
  const retry = { messageId, expectedRevision: page.items[0]!.revision };
  await expect(staff.reconcile(actor, { ...retry, status: "failed" })).rejects.toMatchObject(
    missing,
  );
  expect(await staff.retry(actor, retry)).toEqual({ status: "queued" });
  await expect(staff.claim(actor, { messageId })).rejects.toMatchObject(missing);
  expect((await staff.get(actor, messageId))?.status).toBe("queued");
  for (const input of [
    { status: "unknown", limit: 0 },
    { status: "queued" },
    { status: "failed", cursor: "bad" },
    { status: "failed", recipient: "ignored" },
  ])
    await expect(staff.list(worker, input as never)).rejects.toMatchObject(invalid);
});

test("an uncertain send needs a verified failure before a retry", async () => {
  const { actor, messageId, claim } = await sending("uncertain-failure");
  const api = inbox.deliveries;
  const reference = provider("uncertain-failure");
  await api.settle(actor, claim, { status: "unknown", reference });
  expect(await api.retry(actor, { messageId, expectedRevision: 2 })).toEqual({ status: "stale" });
  await api.receipt(worker, { reference, status: "failed" });
  expect(await api.retry(actor, { messageId, expectedRevision: 2 })).toEqual({ status: "stale" });
  expect(await api.retry(actor, { messageId, expectedRevision: 3 })).toEqual({ status: "queued" });
});

test("late acceptance suspends a queued retry until a failure receipt and a fresh explicit retry", async () => {
  const { actor, messageId, claim } = await sending("late-sent");
  const api = inbox.deliveries;
  const reference = provider("late-sent");
  await api.settle(actor, claim, { status: "failed", reference });
  await api.retry(actor, { messageId, expectedRevision: 2 });
  const job = harness.replies.filter((r) => r.messageId === messageId).at(-1)!;
  expect(await api.receipt(worker, { reference, status: "sent" })).toEqual({ status: "recorded" });
  expect(await api.claim(actor, job)).toEqual({ status: "settled", outcome: "cancelled" });
  const cancelled = await api.get(actor, messageId);
  expect(cancelled).toMatchObject({ priorReceiptStatus: "sent", retryable: false });
  expect(await api.retry(actor, { messageId, expectedRevision: cancelled!.revision })).toEqual({
    status: "stale",
  });
  expect(await api.receipt(worker, { reference, status: "failed" })).toEqual({
    status: "recorded",
  });
  expect(await api.retry(actor, { messageId, expectedRevision: cancelled!.revision })).toEqual({
    status: "stale",
  });
  const reopened = (await api.list(worker, { status: "failed" })).items.find(
    (r) => r.messageId === messageId,
  );
  expect(reopened).toMatchObject({ priorReceiptStatus: "failed", retryable: true });
  expect(await api.retry(actor, { messageId, expectedRevision: reopened!.revision })).toEqual({
    status: "queued",
  });
  expect(await api.claim(actor, job)).toEqual({ status: "stale" });
  expect(await api.receipt(worker, { reference, status: "sent" })).toEqual({ status: "stale" });
  expect(await api.claim(actor, { messageId })).toMatchObject({ status: "claimed" });
});

test("a failed receipt remains a retry permission after delayed acceptance", async () => {
  const { actor, messageId, claim } = await sending("sent-after-retry");
  const api = inbox.deliveries;
  const reference = provider("sent-after-retry");
  await api.settle(actor, claim, { status: "failed", reference });
  await api.receipt(worker, { reference, status: "failed" });
  await api.retry(actor, { messageId, expectedRevision: 3 });
  await api.receipt(worker, { reference, status: "sent" });
  expect(await api.claim(actor, { messageId })).toMatchObject({ status: "claimed" });
});

test("v2 settlement replay compares normalized provider text", async () => {
  const { actor, claim, messageId } = await sending("old-error");
  const outcome = { status: "failed", error: { code: "400", message: "  rejected  " } } as const;
  const api = inbox.deliveries;
  await api.settle(actor, claim, outcome);
  await harness.executor.query(
    "UPDATE shared_inbox.delivery_attempt SET error_message=$1 WHERE message_id=$2",
    [outcome.error.message, messageId],
  );
  expect(await api.settle(actor, claim, outcome)).toEqual({ status: "duplicate" });
});

test("an older failure arriving after retry still outranks a delayed sent receipt", async () => {
  const { actor, messageId, claim } = await sending("old-failed-first");
  const api = inbox.deliveries;
  const reference = provider("old-failed-first");
  await api.settle(actor, claim, { status: "failed", reference });
  await api.retry(actor, { messageId, expectedRevision: 2 });
  const failure = { reference, status: "failed" } as const;
  const result = await api.receipt(worker, failure);
  await api.receipt(worker, { reference, status: "sent" });
  expect(await api.claim(actor, { messageId })).toMatchObject({ status: "claimed" });
  expect(result).toEqual({ status: "recorded" });
  expect(await api.receipt(worker, failure)).toEqual({ status: "duplicate" });
});
