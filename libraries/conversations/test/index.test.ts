import { expect, test, vi } from "vite-plus/test";
import { createConversations, isConversationsError, resolveEmailThread } from "../src/index.ts";
import type { ConversationsOptions, ConversationsStore } from "../src/index.ts";

/** A store whose one transaction runs at READ COMMITTED and records every call. */
function mockStore() {
  const tx = {
    executor: { query: vi.fn().mockResolvedValue({ rows: [{ isolation: "read committed" }] }) },
    create: vi.fn(),
    revision: vi.fn().mockResolvedValue(1),
    append: vi.fn().mockResolvedValue({ status: "appended", messageId: "m" }),
    page: vi.fn(),
    message: vi.fn(),
    resource: vi.fn().mockResolvedValue(null),
    recent: vi.fn().mockResolvedValue([]),
  };
  const store: ConversationsStore = {
    transaction: (work) => work(tx),
    inTransaction: () => tx,
  };
  return { store, tx };
}

function service(store: ConversationsStore, authorize: ConversationsOptions["authorize"]) {
  return createConversations({ store, authorize }).forTenant("tenant");
}

test("refuses private messages from participants before writing", async () => {
  const { store, tx } = mockStore();
  const conversations = service(store, () => "participant");
  const actor = { conversationId: "thread", actorId: "customer" };
  await expect(
    conversations.append({ ...actor, key: "retry", body: "secret", visibility: "staff" }),
  ).rejects.toSatisfy((error) => isConversationsError(error, "NOT_FOUND"));
  expect(tx.append).not.toHaveBeenCalled();
});

test("commands throw NOT_FOUND for a missing conversation; reads return null", async () => {
  const { store, tx } = mockStore();
  tx.revision.mockResolvedValue(null);
  const conversations = service(store, () => "staff");
  const actor = { conversationId: "missing", actorId: "agent" };
  await expect(
    conversations.append({ ...actor, key: "k", body: "Hello", visibility: "shared" }),
  ).rejects.toSatisfy((error) => isConversationsError(error, "NOT_FOUND"));
  await expect(
    service(store, () => "denied").create(actor, { type: "case", id: "1" }),
  ).rejects.toSatisfy((error) => isConversationsError(error, "NOT_FOUND"));
  await expect(service(store, () => "denied").resource(actor)).resolves.toBeNull();
  expect(tx.append).not.toHaveBeenCalled();
  expect(tx.create).not.toHaveBeenCalled();
});

test("keeps contradictory email references ambiguous", async () => {
  const result = await resolveEmailThread({
    references: ["one", "two"],
    lookup: async (reference) => reference,
  });
  expect(result).toEqual({ status: "ambiguous" });
});

test("authorizes a snapshot of the append after obtaining its write lock", async () => {
  const command = {
    conversationId: "thread",
    actorId: "writer",
    key: "message",
    body: "original",
    visibility: "shared" as const,
  };
  const { store, tx } = mockStore();
  tx.revision.mockImplementation(async () => {
    command.body = "changed while waiting";
    return 1;
  });
  const conversations = service(store, (request) => {
    expect(request).toMatchObject({ actor: { tenantId: "tenant", actorId: "writer" } });
    expect(tx.revision).toHaveBeenCalledWith(
      { tenantId: "tenant", conversationId: "thread" },
      "exclusive",
    );
    return "staff";
  });
  await conversations.append(command);
  expect(tx.append).toHaveBeenCalledWith(expect.objectContaining({ body: "original" }));
});

test("keeps the authorized conversation and cursor while reading context", async () => {
  const { store, tx } = mockStore();
  const first = await (async () => {
    tx.recent.mockResolvedValueOnce([
      { id: "b", authorId: "a", createdAt: "x", body: "b", visibility: "shared", replyTo: null },
      { id: "a", authorId: "a", createdAt: "x", body: "a", visibility: "shared", replyTo: null },
    ]);
    return service(store, () => "staff").publicContext(
      { conversationId: "thread", actorId: "reader" },
      { limit: 1 },
    );
  })();
  const request = { conversationId: "thread", actorId: "reader" };
  const options = { cursor: first?.nextCursor ?? null };
  const conversations = service(store, () => {
    request.conversationId = "other-thread";
    options.cursor = null;
    return "staff";
  });
  await conversations.publicContext(request, options);
  expect(tx.recent).toHaveBeenLastCalledWith(
    { tenantId: "tenant", conversationId: "thread" },
    expect.objectContaining({ before: "b" }),
  );
});

test("refuses invalid input with INVALID_INPUT and the field path", async () => {
  const { store } = mockStore();
  const conversations = service(store, () => "staff");
  const actor = { conversationId: "thread", actorId: "writer" };
  const refusals: [Promise<unknown>, string][] = [
    [conversations.append({ ...actor, key: "k", body: " ", visibility: "shared" }), "body"],
    [conversations.page(actor, { limit: 0 }), "limit"],
    [conversations.page(actor, { cursor: "not a cursor" }), "cursor"],
    [conversations.message({ ...actor, actorId: "" }, "m"), "actorId"],
    [
      resolveEmailThread({ references: Array(51).fill("x"), lookup: async () => null }),
      "references",
    ],
  ];
  for (const [promise, path] of refusals) {
    const error = await promise.then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(isConversationsError(error, "INVALID_INPUT")).toBe(true);
    expect(error).toMatchObject({ details: { path } });
  }
});

test("an invalid clock fails with the library error before appending", async () => {
  const { store } = mockStore();
  const client = createConversations({
    store,
    authorize: () => "staff",
    clock: { now: () => new Date(NaN) },
  }).forTenant("t");
  await expect(
    client.append({
      conversationId: "c",
      actorId: "a",
      key: "k",
      body: "b",
      visibility: "staff",
    }),
  ).rejects.toMatchObject({
    name: "ConversationsError",
    code: "INVALID_INPUT",
    details: { path: "clock" },
  });
});

test("refuses an append outside READ COMMITTED before locking", async () => {
  const { store, tx } = mockStore();
  tx.executor.query.mockResolvedValue({ rows: [{ isolation: "repeatable read" }] });
  const conversations = service(store, () => "staff");
  const error = await conversations
    .append({ conversationId: "c", actorId: "a", key: "k", body: "b", visibility: "staff" })
    .catch((rejection: unknown) => rejection);
  expect(isConversationsError(error, "UNSUPPORTED_ISOLATION")).toBe(true);
  expect(tx.revision).not.toHaveBeenCalled();
});
