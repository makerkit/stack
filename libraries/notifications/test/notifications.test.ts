import { PermanentFailure, StackError } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, expect, test } from "vite-plus/test";
import { createNotifications, isNotificationsError, NotificationsError } from "../src/index.ts";
import type { EmailDelivery, InboxPage, NotificationInput } from "../src/index.ts";
import { postgresNotificationsStore } from "../src/postgres.ts";
import { createTestNotifications } from "../src/testing.ts";
import type { TestNotifications } from "../src/testing.ts";

const open: TestNotifications[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((database) => database.close()));
});

async function setup(options: Parameters<typeof createTestNotifications>[0] = {}) {
  const database = await createTestNotifications(options);
  open.push(database);
  return database;
}

const invitation: NotificationInput = {
  recipientId: "alice",
  key: "invite/1",
  topic: "invitations",
  title: "You were invited",
  body: "Open the workspace to review the invitation.",
  defaults: { inbox: true, email: true },
};

async function emailRow(database: TestNotifications, id: string) {
  const { rows } = await database.executor.query<Record<string, unknown>>(
    `SELECT * FROM notifications.notification WHERE id = $1`,
    [id],
  );
  return rows[0];
}

test("rejects a root executor before a notification can escape a host rollback", async () => {
  const { notifications, executor } = await setup();
  const north = notifications.forTenant("north");
  expect(() => north.inTransaction(executor)).toThrowError(
    expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
  );
});

test("a worker loses its lease at expiry even before another worker claims it", async () => {
  const clock = fakeClock();
  const { notifications } = await setup({ clock });
  const north = notifications.forTenant("north");
  const { id } = await north.publish(invitation);
  const late = await notifications.deliverNext(async () => {
    clock.advance(120_000);
  });
  expect(late).toEqual({ status: "lease_lost", notificationId: id });
  expect(await north.forRecipient("alice").deliveryStatus(id)).toMatchObject({
    status: "sending",
    attempts: 1,
  });
  expect(await notifications.deliverNext(async () => {})).toEqual({
    status: "done",
    notificationId: id,
  });
});

test("a 30-day retry waits for the full delay even across lease boundaries", async () => {
  const clock = fakeClock();
  const delay = 30 * 86_400_000;
  // Policies may expose derived settings through prototype getters.
  class MonthlyRetry {
    maxAttempts = 2;
    initialDelayMs = delay;
    multiplier = 1;
    get maxDelayMs() {
      return this.initialDelayMs;
    }
  }
  const { notifications } = await setup({ clock, retry: new MonthlyRetry() });
  const { id } = await notifications.forTenant("north").publish(invitation);
  const step = await notifications.deliverNext(async () => {
    throw new Error("try next month");
  });
  expect(step).toEqual({ status: "retry", notificationId: id });
  clock.advance(delay - 1);
  expect(await notifications.deliverNext(async () => {})).toEqual({ status: "idle" });
  clock.advance(1);
  expect(await notifications.deliverNext(async () => {})).toEqual({
    status: "done",
    notificationId: id,
  });
});

test("an attempt limit beyond the database counter fails before claiming any work", () => {
  const store = postgresNotificationsStore({ query: async () => ({ rows: [] }) });
  const retry = { maxAttempts: 2_147_483_648, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 };
  expect(() => createNotifications({ store, retry })).toThrowError(
    expect.objectContaining({
      code: "INVALID_INPUT",
      details: { path: "retry.maxAttempts", reason: "out_of_range" },
    }),
  );
});

test("a service on a joined store cannot deliver uncommitted mail", async () => {
  const { notifications, executor } = await setup();
  const store = postgresNotificationsStore(executor);
  await executor.transaction(async (tx) => {
    const joined = createNotifications({ store: store.inTransaction(tx) });
    await joined.forTenant("north").publish(invitation);
    await expect(joined.deliverNext(async () => {})).rejects.toMatchObject({
      code: "ROOT_STORE_REQUIRED",
    });
  });
  expect(await notifications.deliverNext(async () => {})).toMatchObject({ status: "done" });
});

test("a strict-flags consumer pages the inbox with inbox({ cursor: page.nextCursor })", async () => {
  const clock = fakeClock("2026-03-01T09:00:00.000Z");
  const { notifications } = await setup({ clock });
  const north = notifications.forTenant("north");
  for (const key of ["a", "b", "c"]) await north.publish({ ...invitation, key });
  const alice = north.forRecipient("alice");

  const seen: string[] = [];
  let page: InboxPage = await alice.inbox({ limit: 2 });
  seen.push(...page.items.map((item) => item.id));
  while (page.nextCursor !== null) {
    // Under exactOptionalPropertyTypes the cursor type must accept the returned `null`.
    page = await alice.inbox({ limit: 2, cursor: page.nextCursor });
    seen.push(...page.items.map((item) => item.id));
  }
  expect(new Set(seen).size).toBe(3);
  expect((await alice.inbox({ cursor: null })).nextCursor).toBeNull();
  expect(page.items[0]?.createdAt).toBe("2026-03-01T09:00:00.000Z");
  await expect(alice.inbox({ cursor: "not-a-cursor" })).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "cursor", reason: "malformed" },
  });
});

test("deliverNext fails a PermanentFailure without retrying instead of swallowing the error", async () => {
  const { notifications, executor } = await setup();
  const { id } = await notifications.forTenant("north").publish(invitation);
  let sends = 0;
  const step = await notifications.deliverNext(async () => {
    sends += 1;
    throw new PermanentFailure("Mailbox alice@example.com does not exist.");
  });
  expect(step).toEqual({ status: "failed", notificationId: id });
  expect(sends).toBe(1);
  const status = await notifications.forTenant("north").forRecipient("alice").deliveryStatus(id);
  expect(status).toEqual({ status: "failed", attempts: 1, lastErrorCode: "PERMANENT_FAILURE" });
  expect(await notifications.deliverNext(async () => {})).toEqual({ status: "idle" });
  const { rows } = await executor.query<{ row: string }>(
    "SELECT n::text AS row FROM notifications.notification n",
    [],
  );
  expect(rows[0]?.row).not.toContain("alice@example.com");
});

test("a transient send error is retried on the configured policy and stores only a sanitized code", async () => {
  const clock = fakeClock();
  const database = await setup({
    clock,
    retry: { maxAttempts: 2, initialDelayMs: 1_000, maxDelayMs: 1_000, multiplier: 1 },
  });
  const { notifications } = database;
  const { id } = await notifications.forTenant("north").publish(invitation);
  const fail = async () => {
    throw new Error("SMTP 550 for alice@example.com");
  };
  expect(await notifications.deliverNext(fail)).toEqual({ status: "retry", notificationId: id });
  expect(await notifications.deliverNext(fail)).toEqual({ status: "idle" });
  clock.advance(1_000);
  const coded = async () => {
    throw new StackError("PROVIDER_THROTTLED", "Slow down for alice@example.com");
  };
  expect(await notifications.deliverNext(coded)).toEqual({ status: "failed", notificationId: id });
  const row = await emailRow(database, id);
  expect(row).toMatchObject({ email_state: "failed", attempt: 2 });
  expect(row?.["last_error_code"]).toBe("PROVIDER_THROTTLED");
});

test("the default retry policy keeps five attempts with a doubling 30 s delay", async () => {
  const clock = fakeClock();
  const { notifications } = await setup({ clock });
  const { id } = await notifications.forTenant("north").publish(invitation);
  const fail = async () => {
    throw new Error("down");
  };
  const steps: string[] = [];
  for (const delay of [30_000, 60_000, 120_000, 240_000, 0]) {
    steps.push((await notifications.deliverNext(fail)).status);
    clock.advance(delay - 1);
    expect((await notifications.deliverNext(fail)).status).toBe("idle");
    clock.advance(1);
  }
  expect(steps).toEqual(["retry", "retry", "retry", "retry", "failed"]);
  const status = await notifications.forTenant("north").forRecipient("alice").deliveryStatus(id);
  expect(status).toEqual({ status: "failed", attempts: 5, lastErrorCode: "SEND_FAILED" });
});

test("a delivery carries a stable idempotency key and the injected clock's times", async () => {
  const clock = fakeClock("2026-05-05T05:05:05.555Z");
  const { notifications } = await setup({ clock });
  const north = notifications.forTenant("north");
  const { id } = await north.publish(invitation);
  const deliveries: EmailDelivery[] = [];
  expect(
    await notifications.deliverNext(async (delivery) => void deliveries.push(delivery)),
  ).toEqual({ status: "done", notificationId: id });
  expect(deliveries[0]).toEqual({
    scope: { tenantId: "north", recipientId: "alice" },
    notification: {
      id,
      topic: invitation.topic,
      title: invitation.title,
      body: invitation.body,
      createdAt: "2026-05-05T05:05:05.555Z",
    },
    idempotencyKey: `notification-email/${id}`,
  });
  clock.advance(1_000);
  const alice = north.forRecipient("alice");
  expect(await alice.markRead(id)).toEqual({ status: "read" });
  expect(await alice.markRead(id)).toEqual({ status: "already_read" });
  expect((await alice.inbox()).items[0]?.readAt).toBe("2026-05-05T05:05:06.555Z");
});

test("publication replays, conflicts and refusals use NotificationsError codes", async () => {
  const { notifications } = await setup();
  const north = notifications.forTenant("north");
  const first = await north.publish(invitation);
  expect(first.status).toBe("published");
  expect(await north.publish(invitation)).toEqual({ ...first, status: "duplicate" });

  const conflict = await north.publish({ ...invitation, title: "Changed" }).catch((e) => e);
  expect(conflict).toBeInstanceOf(NotificationsError);
  expect(isNotificationsError(conflict, "CONFLICT")).toBe(true);
  expect(conflict.name).toBe("NotificationsError");

  const alice = north.forRecipient("alice");
  await expect(alice.markRead("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(alice.deliveryStatus("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Another tenant's recipient cannot see the notification.
  await expect(
    notifications.forTenant("south").forRecipient("alice").markRead(first.id),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });

  expect(() => notifications.forTenant("x\0y")).toThrow(
    expect.objectContaining({
      code: "INVALID_INPUT",
      details: { path: "tenantId", reason: "control_character" },
    }),
  );
  await expect(north.publish({ ...invitation, body: "x\ud800" })).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "body", reason: "malformed_unicode" },
  });
  await expect(alice.inbox({ limit: 101 })).rejects.toMatchObject({
    details: { path: "limit", reason: "out_of_range" },
  });
  await expect(alice.setPreferences("tasks", { inbox: true } as never)).rejects.toMatchObject({
    details: { path: "preferences.email", reason: "not_boolean" },
  });
  expect(() =>
    createNotifications({
      store: postgresNotificationsStore({ query: async () => ({ rows: [] }) }),
      retry: { maxAttempts: 0, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
    }),
  ).toThrow(expect.objectContaining({ name: "NotificationsError", code: "INVALID_INPUT" }));
});

test("preferences apply to later publications and inTransaction rolls back with the host", async () => {
  const { notifications, executor } = await setup();
  const north = notifications.forTenant("north");
  const alice = north.forRecipient("alice");
  expect(await alice.preferences("invitations")).toBeNull();
  await alice.setPreferences("invitations", { inbox: false, email: false });
  const muted = await north.publish(invitation);
  expect(muted).toMatchObject({ inbox: false, email: false });
  expect((await alice.deliveryStatus(muted.id)).status).toBe("suppressed");

  await expect(
    executor.transaction(async (tx) => {
      await north.inTransaction(tx).publish({ ...invitation, key: "rolled-back" });
      throw new Error("host write failed");
    }),
  ).rejects.toThrow("host write failed");
  await alice.setPreferences("invitations", { inbox: true, email: true });
  expect((await alice.inbox()).items).toEqual([]);
  expect(await alice.unreadCount()).toBe(0);
});
