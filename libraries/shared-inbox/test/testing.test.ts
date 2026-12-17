import { encodeCursor } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, beforeAll, describe, expect, expectTypeOf, test } from "vite-plus/test";
import type { Receipt, SharedInboxClient } from "../src/index.ts";
import { createTestSharedInbox } from "../src/testing.ts";
import type { TestSharedInbox } from "../src/testing.ts";

const minute = 60_000;

describe("an inbox in the default schemas", () => {
  const clock = fakeClock("2026-06-01T09:00:00.000Z");
  let harness: TestSharedInbox;
  let inbox: SharedInboxClient;
  beforeAll(async () => {
    harness = await createTestSharedInbox({ clock });
    inbox = harness.inbox.forTenant("acme");
  });
  afterAll(() => harness.close());

  const agent = (conversationId: string) => ({ conversationId, actorId: "agent" });
  const customer = (conversationId: string) => ({ conversationId, actorId: "customer" });
  const oldestQueue = async () =>
    (
      await inbox.list({ actorId: "agent" }, { state: "waiting_for_team", order: "oldest" })
    )?.items.map((ticket) => ticket.conversationId);

  test("assigning a ticket doesn't reorder the oldest queue (plan 1.6)", async () => {
    for (const [index, id] of ["t1", "t2", "t3"].entries()) {
      expect(await inbox.open(agent(id), { type: "case", id })).toEqual({ status: "created", id });
      clock.set(new Date(Date.parse("2026-06-01T09:00:00.000Z") + index * minute));
      const received = await inbox.execute({
        ...customer(id),
        type: "receive",
        key: `mail-${id}`,
        body: "Help, please.",
      });
      expect(received.status).toBe("applied");
    }
    expect(await oldestQueue()).toEqual(["t1", "t2", "t3"]);

    clock.advance(5 * minute);
    const t1 = await inbox.get(agent("t1"));
    expect(t1?.waitingSince).toBe("2026-06-01T09:00:00.000Z");
    const assigned = await inbox.execute({
      ...agent("t1"),
      type: "assign",
      key: "assign-t1",
      assigneeId: "agent",
      expectedRevision: t1?.revision ?? -1,
    });
    expect(assigned.status).toBe("applied");
    expect(await oldestQueue()).toEqual(["t1", "t2", "t3"]);
    // lastActivityAt keeps meaning "last command of any kind".
    expect((await inbox.get(agent("t1")))?.lastActivityAt).toBe("2026-06-01T09:07:00.000Z");
  });

  test("an agent reply clears waitingSince and sets firstResponseAt once (plan 1.6)", async () => {
    clock.set("2026-06-01T10:00:00.000Z");
    const ticket = await inbox.get(agent("t2"));
    const transcript = await harness.conversations.forTenant("acme").publicContext(agent("t2"));
    const reply = await inbox.execute({
      ...agent("t2"),
      type: "reply",
      key: "reply-t2",
      body: "On it.",
      expectedRevision: ticket?.revision ?? -1,
      conversationRevision: transcript?.revision ?? -1,
    });
    expect(reply.status).toBe("applied");
    expect(await inbox.get(agent("t2"))).toMatchObject({
      state: "waiting_for_customer",
      waitingSince: null,
      firstResponseAt: "2026-06-01T10:00:00.000Z",
    });
    expect(harness.replies).toEqual([
      {
        tenantId: "acme",
        conversationId: "t2",
        messageId: reply.status === "applied" ? reply.messageId : "",
      },
    ]);

    clock.set("2026-06-01T11:00:00.000Z");
    await inbox.execute({ ...customer("t2"), type: "receive", key: "mail-t2-2", body: "Thanks!" });
    expect(await inbox.get(agent("t2"))).toMatchObject({
      state: "waiting_for_team",
      waitingSince: "2026-06-01T11:00:00.000Z",
      firstResponseAt: "2026-06-01T10:00:00.000Z",
    });
    expect(await oldestQueue()).toEqual(["t1", "t3", "t2"]);

    const first = await inbox.list(
      { actorId: "agent" },
      { state: "waiting_for_team", order: "oldest", limit: 2 },
    );
    const rest = await inbox.list(
      { actorId: "agent" },
      { state: "waiting_for_team", order: "oldest", limit: 2, cursor: first?.nextCursor ?? null },
    );
    expect(rest).toMatchObject({ items: [{ conversationId: "t2" }], nextCursor: null });
  });

  test("open and reportDelivery return status objects, and Receipt is exported", async () => {
    expect(await inbox.open(agent("t1"), { type: "case", id: "t1" })).toEqual({
      status: "duplicate",
      id: "t1",
    });
    const messageId = harness.replies[0]?.messageId ?? "";
    const report = { messageId, expectedRevision: 0, status: "sent" as const };
    expect(await inbox.reportDelivery(agent("t2"), report)).toEqual({ status: "recorded" });
    expect(await inbox.reportDelivery(agent("t2"), report)).toEqual({ status: "duplicate" });
    expectTypeOf<Receipt>().toEqualTypeOf<{
      key: string;
      content: string;
      messageId: string | null;
      revision?: number | null;
    }>();
  });
});

test("replays and adopted source receipts return the original revision after newer commands", async () => {
  const harness = await createTestSharedInbox();
  try {
    const inbox = harness.inbox.forTenant("replay");
    const actor = { conversationId: "case", actorId: "agent" };
    await inbox.open(actor, { type: "case", id: "one" });
    const receive = { ...actor, type: "receive", key: "legacy", body: "Help" } as const;
    const original = await inbox.execute(receive);
    const expected = { ...original, status: "duplicate" };
    await inbox.execute({ ...actor, type: "close", key: "close", expectedRevision: 1 });
    expect(await inbox.execute(receive)).toEqual(expected);
    const sourced = { ...receive, source: { mailbox: "box", eventId: "one" } };
    expect(await inbox.execute(sourced)).toEqual(expected);
    expect(await inbox.execute({ ...sourced, key: "retry" })).toEqual(expected);
    expect((await inbox.get(actor))?.revision).toBe(2);
    const distinct = await inbox.execute({
      ...sourced,
      source: { ...sourced.source, eventId: "two" },
    });
    expect(distinct).toMatchObject({ status: "applied", revision: 3 });
    expect((await harness.conversations.forTenant("replay").page(actor))?.items).toHaveLength(2);
  } finally {
    await harness.close();
  }
});

test("an approval hook cannot redirect a decision to another pending draft", async () => {
  const harness = await createTestSharedInbox({
    approvals: {
      async request() {},
      async decide({ draft }) {
        draft.id = "b";
      },
    },
  });
  try {
    const inbox = harness.inbox.forTenant("t");
    const actor = { actorId: "writer", conversationId: "case" };
    await inbox.open(actor, { type: "case", id: "one" });
    for (const [expectedRevision, key] of ["a", "b"].entries()) {
      await inbox.execute({
        ...actor,
        type: "propose",
        key,
        expectedRevision,
        conversationRevision: 0,
        body: "proposal",
      });
    }
    await inbox.execute({
      ...actor,
      actorId: "reviewer",
      type: "reject",
      key: "reject",
      expectedRevision: 2,
      draftId: "a",
    });
    expect((await inbox.draft(actor, "a"))?.status).toBe("rejected");
    expect((await inbox.draft(actor, "b"))?.status).toBe("pending");
  } finally {
    await harness.close();
  }
});

test("missing draft queues return null and an explicit false filters out pending reviews", async () => {
  const harness = await createTestSharedInbox();
  try {
    const inbox = harness.inbox.forTenant("review");
    const actor = { conversationId: "pending", actorId: "agent" };
    expect(await inbox.pendingDrafts(actor)).toBeNull();
    for (const id of ["pending", "empty"]) {
      await inbox.open({ ...actor, conversationId: id }, { type: "case", id });
    }
    expect(await inbox.pendingDrafts(actor)).toEqual({ items: [], nextCursor: null });
    await inbox.execute({
      ...actor,
      type: "propose",
      key: "draft",
      body: "Hi",
      expectedRevision: 0,
      conversationRevision: 0,
    });
    const state = "waiting_for_team";
    expect((await inbox.list(actor, { state }))?.items).toHaveLength(2);
    expect(
      (await inbox.list(actor, { state, pendingReview: false }))?.items.map(
        (t) => t.conversationId,
      ),
    ).toEqual(["empty"]);
    expect(
      (await inbox.list(actor, { state, pendingReview: true }))?.items.map((t) => t.conversationId),
    ).toEqual(["pending"]);
  } finally {
    await harness.close();
  }
});

test("invalid clocks cannot leave a new conversation behind after a caught open error", async () => {
  const harness = await createTestSharedInbox({ clock: { now: () => new Date(NaN) } });
  try {
    const actor = { conversationId: "case", actorId: "agent" };
    const inbox = harness.inbox.forTenant("clock");
    const error = await harness.executor.transaction((tx) =>
      inbox
        .inTransaction(tx)
        .open(actor, { type: "case", id: "x" })
        .catch((cause: unknown) => cause),
    );
    expect(await harness.conversations.forTenant("clock").resource(actor)).toBeNull();
    expect(error).toMatchObject({
      name: "SharedInboxError",
      code: "INVALID_INPUT",
      details: { path: "clock" },
    });
  } finally {
    await harness.close();
  }
});

test("malformed command, page and delivery inputs never reach PostgreSQL", async () => {
  const harness = await createTestSharedInbox();
  try {
    const inbox = harness.inbox.forTenant("t");
    const actor = { conversationId: "case", actorId: "agent" };
    const state = "waiting_for_team";
    const invalid = { name: "SharedInboxError", code: "INVALID_INPUT" };
    await expect(inbox.execute(null as never)).rejects.toMatchObject(invalid);
    await expect(inbox.reportDelivery(actor, null as never)).rejects.toMatchObject(invalid);
    await expect(inbox.pendingDrafts(actor, null as never)).rejects.toMatchObject(invalid);
    await expect(
      inbox.pendingDrafts(actor, { cursor: encodeCursor({ id: "bad\0id" }) }),
    ).rejects.toMatchObject(invalid);
    for (const at of [null, "2026-02-30T00:00:00.000Z", "2026-03-01", "0000-01-01T00:00:00.000Z"]) {
      await expect(
        inbox.list(actor, { state, cursor: encodeCursor({ id: "case", at }) }),
      ).rejects.toMatchObject(invalid);
    }
    await expect(
      inbox.list(actor, {
        state,
        order: "oldest",
        cursor: encodeCursor({ at: null, id: "bad\0id" }),
      }),
    ).rejects.toMatchObject(invalid);
  } finally {
    await harness.close();
  }
});

test("works with non-default schemas for both Shared Inbox and Conversations", async () => {
  const harness = await createTestSharedInbox({
    schema: "Inbox_Custom",
    conversationsSchema: "Conversations_Custom",
  });
  try {
    const inbox = harness.inbox.forTenant("acme");
    const actor = { conversationId: "c1", actorId: "agent" };
    expect((await inbox.open(actor, { type: "case", id: "1" })).status).toBe("created");
    expect((await inbox.execute({ ...actor, type: "receive", key: "k", body: "Hi" })).status).toBe(
      "applied",
    );
    const { rows } = await harness.executor.query<{ schema: string }>(
      `SELECT DISTINCT table_schema AS schema FROM information_schema.tables
       WHERE table_name IN ('ticket','conversation') ORDER BY 1`,
      [],
    );
    expect(rows.map((row) => row.schema)).toEqual(["Conversations_Custom", "Inbox_Custom"]);
  } finally {
    await harness.close();
  }
});
