import { ConversationsError } from "@makerkit/conversations";
import type { ConversationsService } from "@makerkit/conversations";
import { expect, test, vi } from "vite-plus/test";
import { createSharedInbox, isSharedInboxError } from "../src/index.ts";
import type { InboxAuthorization, SharedInboxStore, Ticket } from "../src/index.ts";

const ticket: Ticket = {
  tenantId: "tenant",
  conversationId: "case",
  state: "waiting_for_team",
  assigneeId: null,
  revision: 0,
  lastActivityAt: "2026-01-01T00:00:00.000Z",
  waitingSince: null,
  firstResponseAt: null,
  pendingReview: false,
  automationPaused: false,
};

function setup(authorize: (request: InboxAuthorization) => boolean = () => false) {
  const conversation = {
    lockForWrite: vi.fn().mockResolvedValue(0),
    append: vi.fn(),
    create: vi.fn(),
  };
  const conversations = {
    forTenant: () => ({ inTransaction: () => conversation }),
  } as unknown as ConversationsService;
  const tx = {
    executor: { query: vi.fn().mockResolvedValue({ rows: [{ isolation: "read committed" }] }) },
    create: vi.fn(),
    get: vi.fn().mockResolvedValue(ticket),
    receipt: vi.fn().mockResolvedValue(null),
    saveReceipt: vi.fn(),
    delivery: vi.fn(),
    queueDelivery: vi.fn(),
    updateDelivery: vi.fn(),
    lockInbound: vi.fn(),
    saveInbound: vi.fn(),
    draft: vi.fn(),
    pendingDrafts: vi.fn(),
    createDraft: vi.fn(),
    decideDraft: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
  };
  const store: SharedInboxStore = { transaction: (work) => work(tx), inTransaction: () => tx };
  const authorizeSpy = vi.fn(authorize);
  const inbox = createSharedInbox({
    store,
    conversations,
    authorize: authorizeSpy,
    enqueueReply: vi.fn(),
  }).forTenant("tenant");
  return { inbox, tx, conversation, authorize: authorizeSpy };
}

test("untrusted actors cannot issue staff inbox commands", async () => {
  const { inbox, tx } = setup();
  await expect(
    inbox.execute({
      type: "assign",
      expectedRevision: 0,
      key: "assign",
      assigneeId: "agent",
      conversationId: "case",
      actorId: "customer",
    }),
  ).rejects.toSatisfy((error) => isSharedInboxError(error, "NOT_FOUND"));
  expect(tx.save).not.toHaveBeenCalled();
});

test("commands throw NOT_FOUND for a missing or refused ticket; reads return null", async () => {
  const refused = setup(() => false);
  const actor = { conversationId: "case", actorId: "customer" };
  await expect(refused.inbox.open(actor, { type: "t", id: "1" })).rejects.toSatisfy((error) =>
    isSharedInboxError(error, "NOT_FOUND"),
  );
  const report = { messageId: "m", expectedRevision: 0, status: "sent" as const };
  await expect(refused.inbox.reportDelivery(actor, report)).rejects.toSatisfy((error) =>
    isSharedInboxError(error, "NOT_FOUND"),
  );
  await expect(refused.inbox.get(actor)).resolves.toBeNull();
  await expect(refused.inbox.delivery(actor, "m")).resolves.toBeNull();

  const missing = setup(() => true);
  missing.tx.get.mockResolvedValue(null);
  await expect(
    missing.inbox.execute({ ...actor, type: "close", key: "close", expectedRevision: 0 }),
  ).rejects.toSatisfy((error) => isSharedInboxError(error, "NOT_FOUND"));
  await expect(missing.inbox.reportDelivery(actor, report)).rejects.toSatisfy((error) =>
    isSharedInboxError(error, "NOT_FOUND"),
  );
  await expect(missing.inbox.execute({ ...actor, ...decision, type: "reject" })).rejects.toSatisfy(
    (error) => isSharedInboxError(error, "NOT_FOUND"),
  );
  expect(missing.tx.save).not.toHaveBeenCalled();

  // Conversations' own refusal surfaces as this library's error.
  const conversationsRefused = setup(() => true);
  conversationsRefused.conversation.create.mockRejectedValue(
    new ConversationsError("NOT_FOUND", "Conversation not found."),
  );
  await expect(
    conversationsRefused.inbox.open(actor, { type: "t", id: "1" }),
  ).rejects.toMatchObject({ name: "SharedInboxError", code: "NOT_FOUND" });
});

test("one authorize hook sees each operation once, after the conversation and ticket locks", async () => {
  const { inbox, tx, conversation, authorize } = setup(() => {
    expect(conversation.lockForWrite).toHaveBeenCalledWith("case");
    expect(tx.get).toHaveBeenCalledWith({ tenantId: "tenant", conversationId: "case" }, true);
    return true;
  });
  await inbox.execute({
    type: "handoff",
    expectedRevision: 0,
    key: "handoff",
    assigneeId: "agent",
    conversationId: "case",
    actorId: "bot",
  });
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(authorize.mock.calls[0]?.[0]).toMatchObject({
    actor: { tenantId: "tenant", actorId: "bot" },
    operation: "handoff",
    conversationId: "case",
    assigneeId: "agent",
  });

  conversation.create.mockResolvedValue({ status: "created", id: "case" });
  expect(
    await inbox.open({ conversationId: "case", actorId: "agent" }, { type: "t", id: "1" }),
  ).toEqual({ status: "created", id: "case" });
  expect(authorize).toHaveBeenCalledTimes(2);
  expect(authorize.mock.calls[1]?.[0]).toMatchObject({ operation: "open" });
  // Commands and reads reach the host in one shape, so a serialized request is stable.
  expect(authorize.mock.calls.map(([request]) => Object.keys(request).join())).toEqual([
    "actor,operation,conversationId,assigneeId,tx",
    "actor,operation,conversationId,tx",
  ]);
});

test("reads only the queue filters that were authorized", async () => {
  const filters = { state: "waiting_for_team" as const, assigneeId: "agent" };
  const { inbox, tx } = setup((request) => {
    expect(request).toMatchObject({ operation: "list", query: { assigneeId: "agent" } });
    filters.assigneeId = "another-assignee";
    return true;
  });
  await inbox.list({ actorId: "agent" }, filters);
  expect(tx.list).toHaveBeenCalledWith("tenant", expect.objectContaining({ assigneeId: "agent" }));
});

test("refuses a malformed queue cursor with INVALID_INPUT", async () => {
  const { inbox, tx } = setup(() => true);
  for (const cursor of ["not json", "e30", "W10", "eyJhdCI6MX0"]) {
    const error = await inbox.list({ actorId: "agent" }, { state: "closed", cursor }).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(isSharedInboxError(error, "INVALID_INPUT")).toBe(true);
    expect(error).toMatchObject({ details: { path: "cursor", reason: "malformed" } });
  }
  expect(tx.list).not.toHaveBeenCalled();
});

const draft = {
  tenantId: "tenant",
  conversationId: "case",
  id: "draft",
  body: "Proposed reply",
  authorId: "author",
  conversationRevision: 0,
  status: "pending" as const,
  decidedBy: null,
  approvedMessageId: null,
};
const decision = { expectedRevision: 0, key: "decide", draftId: "draft", conversationId: "case" };

test("a draft's author cannot decide it", async () => {
  const { inbox, tx } = setup(() => true);
  tx.draft.mockResolvedValue(draft);
  for (const type of ["approve", "reject"] as const) {
    await expect(inbox.execute({ ...decision, type, actorId: "author" })).rejects.toMatchObject({
      name: "SharedInboxError",
      code: "FORBIDDEN",
      details: { reason: "self_review" },
    });
  }
  expect(tx.decideDraft).not.toHaveBeenCalled();
  expect(tx.save).not.toHaveBeenCalled();
});

test("rejecting a draft records the decision without sending a reply", async () => {
  const { inbox, tx } = setup(() => true);
  tx.draft.mockResolvedValue(draft);
  await expect(
    inbox.execute({ ...decision, type: "reject", actorId: "reviewer" }),
  ).resolves.toEqual({ status: "applied", messageId: null, draftId: "draft", revision: 1 });
  expect(tx.decideDraft).toHaveBeenCalledWith(draft, {
    status: "rejected",
    actorId: "reviewer",
    messageId: null,
  });
  expect(tx.queueDelivery).not.toHaveBeenCalled();
});

test("a decided draft cannot be decided again", async () => {
  const { inbox, tx } = setup(() => true);
  tx.draft.mockResolvedValue({ ...draft, status: "rejected" });
  await expect(
    inbox.execute({ ...decision, type: "approve", actorId: "reviewer" }),
  ).resolves.toEqual({ status: "draft_decided" });
});

test("caller keys may not use the reserved source prefix", async () => {
  const { inbox } = setup(() => true);
  const error = await inbox
    .execute({
      type: "close",
      key: "source/abc",
      expectedRevision: 0,
      conversationId: "case",
      actorId: "a",
    })
    .catch((rejection: unknown) => rejection);
  expect(isSharedInboxError(error, "INVALID_INPUT")).toBe(true);
});

test("approving or rejecting a missing draft throws NOT_FOUND", async () => {
  const { inbox, tx } = setup(() => true);
  tx.draft.mockResolvedValue(null);
  for (const type of ["approve", "reject"] as const) {
    await expect(inbox.execute({ ...decision, type, actorId: "reviewer" })).rejects.toSatisfy(
      (error) => isSharedInboxError(error, "NOT_FOUND"),
    );
  }
  expect(tx.decideDraft).not.toHaveBeenCalled();
  expect(tx.save).not.toHaveBeenCalled();
});

test("Conversations refusing a command's message surfaces as SharedInboxError NOT_FOUND", async () => {
  const { inbox, tx, conversation } = setup(() => true);
  conversation.append.mockRejectedValue(
    new ConversationsError("NOT_FOUND", "Conversation not found."),
  );
  const error = await inbox
    .execute({
      conversationId: "case",
      actorId: "agent",
      type: "note",
      key: "n",
      body: "Hi",
      expectedRevision: 0,
    })
    .then(
      () => null,
      (rejection: unknown) => rejection,
    );
  expect(isSharedInboxError(error, "NOT_FOUND")).toBe(true);
  expect(tx.save).not.toHaveBeenCalled();
});

test("open validates the resource and wraps every Conversations error", async () => {
  const { inbox, conversation } = setup(() => true);
  const actor = { conversationId: "case", actorId: "agent" };
  for (const [resource, path] of [
    [{ type: "", id: "1" }, "resource.type"],
    [{ type: "case", id: "a\u0000b" }, "resource.id"],
  ] as const) {
    await expect(inbox.open(actor, resource)).rejects.toMatchObject({
      name: "SharedInboxError",
      code: "INVALID_INPUT",
      details: { path },
    });
  }
  expect(conversation.create).not.toHaveBeenCalled();

  conversation.create.mockRejectedValue(
    new ConversationsError("INVALID_INPUT", "Invalid x.", {
      details: { path: "x", reason: "empty" },
    }),
  );
  await expect(inbox.open(actor, { type: "case", id: "1" })).rejects.toMatchObject({
    name: "SharedInboxError",
    code: "INVALID_INPUT",
    details: { path: "x", reason: "empty" },
  });
});
