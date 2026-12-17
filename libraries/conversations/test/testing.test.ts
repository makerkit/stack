import { encodeCursor } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, beforeAll, expect, expectTypeOf, test } from "vite-plus/test";
import type { CreateResult, Message } from "../src/index.ts";
import type { ConversationsClient } from "../src/index.ts";
import type { TestConversations } from "../src/testing.ts";
import { createTestConversations } from "../src/testing.ts";

const clock = fakeClock("2026-03-01T09:30:00.000Z");
let harness: TestConversations;
let tenant: ConversationsClient;
beforeAll(async () => {
  harness = await createTestConversations({
    clock,
    authorize: ({ actor }) => (actor.actorId === "customer" ? "participant" : "staff"),
  });
  tenant = harness.conversations.forTenant("acme");
});
afterAll(() => harness.close());

const agent = { conversationId: "ticket-1", actorId: "agent" };
const customer = { ...agent, actorId: "customer" };

test("a missing thread and a thread with zero messages are distinct", async () => {
  const other = { ...agent, conversationId: "empty" };
  expect(await tenant.page(other)).toBeNull();
  await tenant.create(other, { type: "order", id: "empty" });
  expect(await tenant.page(other)).toEqual({ items: [], nextCursor: null });
});

test("invalid cursor IDs and null page options are typed input errors", async () => {
  for (const read of [tenant.page.bind(tenant), tenant.publicContext.bind(tenant)]) {
    for (const id of ["", "bad\0id", "\ud800", "x".repeat(256)]) {
      await expect(read(agent, { cursor: encodeCursor({ id }) })).rejects.toMatchObject({
        code: "INVALID_INPUT",
        details: { path: "cursor" },
      });
    }
    await expect(read(agent, null as never)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
});

test("create reports its outcome as a status union and throws NOT_FOUND when refused", async () => {
  const created = await tenant.create(agent, { type: "order", id: "42" });
  expectTypeOf(created).toEqualTypeOf<CreateResult>();
  expect(created).toEqual({ status: "created", id: "ticket-1" });
  expect(await tenant.create(agent, { type: "order", id: "42" })).toEqual({
    status: "duplicate",
    id: "ticket-1",
  });
  expect(await tenant.create(agent, { type: "order", id: "43" })).toEqual({
    status: "key_conflict",
  });
  await expect(tenant.create(customer, { type: "order", id: "44" })).rejects.toMatchObject({
    name: "ConversationsError",
    code: "NOT_FOUND",
  });
});

test("message createdAt is a non-null ISO string from the injected clock (plan 1.8)", async () => {
  const appended = await tenant.append({
    ...customer,
    key: "first",
    body: "Where is my order?",
    visibility: "shared",
  });
  expect(appended.status).toBe("appended");
  const page = await tenant.page(customer);
  const message = page?.items[0];
  expectTypeOf<Message["createdAt"]>().toEqualTypeOf<string>();
  expect(message?.createdAt).toBe("2026-03-01T09:30:00.000Z");
});

test("pages with opaque cursors and hides staff notes from participants", async () => {
  await tenant.append({ ...agent, key: "note", body: "Check stock.", visibility: "staff" });
  clock.advance(1000);
  await tenant.append({ ...agent, key: "reply", body: "On its way.", visibility: "shared" });

  const first = await tenant.page(customer, { limit: 1 });
  expect(first?.items.map((item) => item.body)).toEqual(["Where is my order?"]);
  const second = await tenant.page(customer, { limit: 1, cursor: first?.nextCursor ?? null });
  expect(second).toMatchObject({ items: [{ body: "On its way." }], nextCursor: null });

  const staff = await tenant.page(agent);
  expect(staff?.items).toHaveLength(3);
  const context = await tenant.publicContext(agent);
  expect(context?.items.map((item) => item.body)).toEqual(["Where is my order?", "On its way."]);
  expect(context?.revision).toBe(3);
});
