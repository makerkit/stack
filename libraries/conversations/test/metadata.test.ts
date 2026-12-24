import { migrate } from "@makerkit/stack-kit/sql";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { createConversations } from "../src/index.ts";
import type { ConversationsClient } from "../src/index.ts";
import { messageMetadataMigrations, postgresConversationsStore } from "../src/postgres.ts";
import { createTestConversations } from "../src/testing.ts";
import type { TestConversations } from "../src/testing.ts";

const staff = { actorId: "staff", conversationId: "case" };
const participant = { ...staff, actorId: "customer" };
const input = { ...participant, key: "voice", body: "Recording", visibility: "shared" } as const;
const resource = { type: "order", id: "one" };
let harness: TestConversations;
let thread: ConversationsClient;
let id: string;

beforeAll(async () => {
  harness = await createTestConversations({
    messageMetadata: true,
    schema: "Support",
    authorize({ actor, operation }) {
      if (actor.actorId === "customer") return "participant";
      if (actor.actorId === "reader" && operation === "patch_metadata") return "denied";
      return "staff";
    },
  });
  thread = harness.conversations.forTenant("acme");
  await thread.create(staff, resource);
  const result = await thread.append(input);
  if (result.status !== "appended") throw new Error("Setup failed");
  id = result.messageId;
});

afterAll(() => harness.close());

test("staff can enrich shared messages without changing append identity or the public transcript", async () => {
  const original = await thread.message(participant, id);
  expect(original).not.toHaveProperty("metadata");
  const patch = { media: { kind: "voice", seconds: 3 }, transcript: "Hello" };
  const pending = thread.patchMessageMetadata(staff, id, patch);
  patch.media.kind = "changed";
  await pending;
  expect((await thread.message(staff, id))?.metadata).toEqual({
    media: { kind: "voice", seconds: 3 },
    transcript: "Hello",
  });
  await thread.patchMessageMetadata(staff, id, { media: { seconds: 4 }, reason: null });
  const updated = {
    ...original,
    metadata: { media: { seconds: 4 }, transcript: "Hello", reason: null },
  };
  expect(await thread.message(staff, id)).toEqual(updated);
  expect((await thread.page(staff))?.items).toEqual([updated]);
  expect(await thread.message(participant, id)).toEqual(original);
  expect((await thread.page(participant))?.items).toEqual([original]);
  expect(await thread.publicContext(staff)).toEqual({
    items: [original],
    revision: 1,
    nextCursor: null,
  });
  expect(await thread.append(input)).toEqual({ status: "duplicate", messageId: id });
  expect(await thread.revision(staff)).toBe(1);
});

test("refuses participants, denied staff, missing messages, and mismatched scopes alike", async () => {
  const other = harness.conversations.forTenant("other");
  await other.create(staff, resource);
  const elsewhere = { ...staff, conversationId: "elsewhere" };
  await thread.create(elsewhere, resource);
  const before = await thread.message(staff, id);
  for (const [client, actor, key] of [
    [thread, participant, id],
    [thread, { ...staff, actorId: "reader" }, id],
    [thread, staff, "missing"],
    [thread, elsewhere, id],
    [other, staff, id],
  ] as const) {
    await expect(client.patchMessageMetadata(actor, key, { changed: true })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
  expect(await thread.message(staff, id)).toEqual(before);
});

test("a rolled back host transaction leaves no patch behind", async () => {
  const before = await thread.message(staff, id);
  await expect(
    harness.executor.transaction(async (tx) => {
      const joined = thread.inTransaction(tx);
      await joined.patchMessageMetadata(staff, id, { pending: true });
      expect((await joined.message(staff, id))?.metadata).toMatchObject({ pending: true });
      throw new Error("cancel");
    }),
  ).rejects.toThrow("cancel");
  expect(await thread.message(staff, id)).toEqual(before);
});

test("rejects values that JSON would silently change or PostgreSQL cannot store", async () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  for (const patch of [
    null,
    [],
    1,
    cycle,
    { nested: [undefined] },
    { n: NaN },
    { date: new Date() },
    { bad: "\0" },
    { "\ud800": 1 },
  ]) {
    await expect(thread.patchMessageMetadata(staff, id, patch as never)).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
  }
});

test("an existing database can enable metadata independently and keep old callers working", async () => {
  const legacy = await createTestConversations();
  try {
    const old = legacy.conversations.forTenant("a");
    await old.create(staff, resource);
    const result = await old.append(input);
    if (result.status !== "appended") throw new Error("Setup failed");
    const key = result.messageId;
    await expect(old.patchMessageMetadata(staff, key, {})).rejects.toMatchObject({
      code: "INVALID_INPUT",
    });
    const options = { executor: legacy.executor, migrations: messageMetadataMigrations };
    await migrate(options);
    expect((await migrate(options)).applied).toEqual([]);
    const enabled = createConversations({
      store: postgresConversationsStore(legacy.executor, { messageMetadata: true }),
      authorize: () => "staff",
    }).forTenant("a");
    expect((await enabled.message(staff, key))?.metadata).toEqual({});
    await enabled.patchMessageMetadata(staff, key, { kind: "voice" });
    expect(await old.message(staff, key)).not.toHaveProperty("metadata");
    await old.append({ ...input, key: "new" });
    expect((await enabled.page(staff))?.items.map((row) => row.metadata)).toEqual([
      { kind: "voice" },
      {},
    ]);
  } finally {
    await legacy.close();
  }
});
