import { PermanentFailure } from "@makerkit/stack-kit";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { Webhook } from "standardwebhooks";
import { afterEach, expect, expectTypeOf, test } from "vite-plus/test";
import {
  createIntegrations,
  generateWebhookSecret,
  IntegrationError,
  isIntegrationError,
  signWebhook,
} from "../src/index.ts";
import { postgresIntegrationStore } from "../src/postgres.ts";
import type { IntegrationEvent, Json, WebhookHost, WebhookRequest } from "../src/index.ts";
import { createTestIntegrations } from "../src/testing.ts";
import type { TestIntegrations } from "../src/testing.ts";

const open: TestIntegrations[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((database) => database.close()));
});

async function setup(options: Parameters<typeof createTestIntegrations>[0] = {}) {
  const database = await createTestIntegrations(options);
  open.push(database);
  return database;
}

const secret = generateWebhookSecret();
const subscription = {
  id: "ledger",
  endpoint: "https://ledger.example/events",
  eventTypes: ["invoice.paid"],
  keyId: "ledger-2026-12",
};
const event = { id: "invoice-1", type: "invoice.paid", data: { amount: 3 } };

function host(respond: (request: WebhookRequest) => Promise<number>): WebhookHost {
  return { resolveKey: async () => secret, send: respond };
}

test("410 Gone fails the delivery without retrying and disables the subscription", async () => {
  const clock = fakeClock("2026-06-01T12:00:00.000Z");
  const { integrations } = await setup({ clock });
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  await north.enqueue(event);
  await north.enqueue({ ...event, id: "invoice-2" });

  const step = await north.deliverNext(host(async () => 410));
  expect(step).toMatchObject({ status: "failed" });
  const [gone] = (await north.listDeliveries({ status: "failed" })).items;
  expect(gone).toMatchObject({ attempts: 1, lastStatus: 410, lastFailure: "gone" });
  expect(await north.listSubscriptions()).toEqual([
    {
      id: "ledger",
      endpoint: subscription.endpoint,
      eventTypes: ["invoice.paid"],
      enabled: false,
      disabledAt: "2026-06-01T12:00:00.000Z",
    },
  ]);
  // The other pending delivery waits; nothing more is sent to the gone endpoint.
  expect(await north.deliverNext(host(async () => 204))).toEqual({ status: "idle" });
  expect(await integrations.dueTenants()).toEqual([]);

  const resumed = await north.updateSubscription("ledger", { enabled: true });
  expect(resumed).toMatchObject({ enabled: true, disabledAt: null });
  expect(await north.deliverNext(host(async () => 204))).toMatchObject({ status: "done" });
});

test("a late 410 cannot disable a replacement endpoint", async () => {
  const { integrations } = await setup();
  const client = integrations.forTenant("replacement");
  await client.createSubscription(subscription);
  await client.enqueue(event);
  const replacement = "https://ledger.example/v2";
  const result = await client.deliverNext(
    host(async () => {
      await client.updateSubscription(subscription.id, { endpoint: replacement });
      return 410;
    }),
  );
  expect(result.status).toBe("failed");
  expect(await client.listSubscriptions()).toMatchObject([
    { endpoint: replacement, enabled: true, disabledAt: null },
  ]);
  expect(await client.enqueue({ ...event, id: "later" })).toEqual({ deliveries: 1 });
});

test("an expired final attempt cannot settle even before a worker reaps it", async () => {
  const clock = fakeClock();
  const { integrations } = await setup({
    clock,
    retry: { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 0, multiplier: 1 },
  });
  const client = integrations.forTenant("expired");
  await client.createSubscription(subscription);
  await client.enqueue(event);
  const step = await client.deliverNext(
    host(async () => {
      clock.advance(60_000);
      return 410;
    }),
  );
  expect(step.status).toBe("lease_lost");
  expect(await client.listSubscriptions()).toMatchObject([{ enabled: true }]);
  expect(await client.deliverNext(host(async () => 204))).toEqual({ status: "idle" });
  expect((await client.listDeliveries()).items).toMatchObject([
    { status: "failed", lastFailure: "lease_expired", attempts: 1 },
  ]);
});

test("a 30-day retry remains scheduled until its deadline even if the host edits its options", async () => {
  const clock = fakeClock();
  const delay = 30 * 86_400_000;
  const retry = { maxAttempts: 2, initialDelayMs: delay, maxDelayMs: delay, multiplier: 1 };
  const { integrations } = await setup({ clock, retry });
  const client = integrations.forTenant("long-delay");
  await client.createSubscription(subscription);
  await client.enqueue(event);
  expect((await client.deliverNext(host(async () => 503))).status).toBe("retry");
  clock.advance(delay - 1);
  expect(await integrations.dueTenants()).toEqual([]);
  clock.advance(1);
  retry.maxAttempts = 10;
  expect((await client.deliverNext(host(async () => 503))).status).toBe("failed");
});

test("an attempt budget outside PostgreSQL integer range fails at configuration", async () => {
  const { executor } = await setup();
  const retry = { maxAttempts: 2_147_483_648, initialDelayMs: 1, maxDelayMs: 1, multiplier: 1 };
  expect(() =>
    createIntegrations({ store: postgresIntegrationStore(executor), retry }),
  ).toThrowError(
    expect.objectContaining({
      code: "INVALID_INPUT",
      details: { path: "retry.maxAttempts", reason: "out_of_range" },
    }),
  );
});

test("malformed topics, payloads and pages fail with typed errors before publication", async () => {
  const { integrations } = await setup();
  const client = integrations.forTenant("invalid");
  const invalid = { code: "INVALID_INPUT" };
  const sparse: string[] = [];
  sparse.length = 1;
  await expect(
    client.createSubscription({ ...subscription, eventTypes: sparse }),
  ).rejects.toMatchObject(invalid);
  await client.createSubscription(subscription);
  const cycle: { self?: Json } = {};
  cycle.self = cycle;
  for (const data of [cycle, 1n as unknown as Json]) {
    await expect(client.enqueue({ ...event, data })).rejects.toMatchObject({
      ...invalid,
      details: { path: "data", reason: "not_json" },
    });
  }
  await expect(client.listDeliveries(null as never)).rejects.toMatchObject(invalid);
  expect((await client.listDeliveries()).items).toEqual([]);
});

test("updateSubscription and deleteSubscription manage a subscription's lifecycle", async () => {
  const { integrations } = await setup();
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  await expect(north.createSubscription(subscription)).rejects.toMatchObject({
    code: "SUBSCRIPTION_CONFLICT",
  });
  const updated = await north.updateSubscription("ledger", {
    endpoint: "https://ledger.example/v2",
    eventTypes: ["invoice.voided", "invoice.paid", "invoice.paid"],
    enabled: false,
  });
  expect(updated).toEqual({
    id: "ledger",
    endpoint: "https://ledger.example/v2",
    eventTypes: ["invoice.paid", "invoice.voided"],
    enabled: false,
    disabledAt: null,
  });
  expect(await north.updateSubscription("ledger", {})).toEqual(updated);
  await expect(
    north.updateSubscription("ledger", { endpoint: "http://ledger.example" }),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "endpoint", reason: "not_https" },
  });
  await expect(
    integrations.forTenant("south").updateSubscription("ledger", { enabled: true }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });

  await north.updateSubscription("ledger", { enabled: true });
  await north.enqueue(event);
  expect((await north.listDeliveries()).items).toHaveLength(1);
  expect(await north.deleteSubscription("ledger")).toEqual({ status: "deleted" });
  expect(await north.enqueue(event)).toEqual({ deliveries: 1 });
  expect(await north.listSubscriptions()).toEqual([]);
  expect((await north.listDeliveries()).items).toEqual([]);
  expect(await integrations.dueTenants()).toEqual([]);
  await expect(north.deleteSubscription("ledger")).rejects.toMatchObject({ code: "NOT_FOUND" });
});

test("undefined object properties are dropped like JSON.stringify and refused inside arrays", async () => {
  const { integrations } = await setup();
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  const withOptional: { invoiceId: string; note?: string | undefined } = {
    invoiceId: "inv-1",
    note: undefined,
  };
  expect(await north.enqueue({ ...event, data: withOptional })).toEqual({ deliveries: 1 });
  // The same event without the property is the same content.
  expect(await north.enqueue({ ...event, data: { invoiceId: "inv-1" } })).toEqual({
    deliveries: 1,
  });
  let body = "";
  await north.deliverNext(
    host(async (request) => {
      body = request.body;
      return 204;
    }),
  );
  expect(JSON.parse(body).data).toEqual({ invoiceId: "inv-1" });

  await expect(
    north.enqueue({ ...event, id: "array", data: [1, undefined] as unknown as Json }),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "data", reason: "undefined_in_array" },
  });
  await expect(
    north.enqueue({ ...event, id: "invoice-1", data: { invoiceId: "other" } }),
  ).rejects.toMatchObject({ code: "EVENT_CONFLICT" });
});

test("the Json type accepts optional properties but not undefined array items", () => {
  interface InvoicePaid {
    invoiceId: string;
    note?: string;
    lines: { sku: string; discount?: number }[];
  }
  type InvoicePaidData = { [K in keyof InvoicePaid]: InvoicePaid[K] };
  expectTypeOf<InvoicePaidData>().toExtend<Json>();
  expectTypeOf<{ id: string; type: string; data: InvoicePaidData }>().toExtend<IntegrationEvent>();
  expectTypeOf<(number | undefined)[]>().not.toExtend<Json>();
  expectTypeOf<{ when: Date }>().not.toExtend<Json>();
});

test("signs with the injected clock in a format the reference verifier accepts", async () => {
  const clock = fakeClock();
  clock.set(new Date());
  const { integrations } = await setup({ clock });
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  await north.enqueue(event);
  // Ahead of the host clock but within the receiver's tolerance.
  clock.advance(120_000);
  let request: WebhookRequest | undefined;
  const step = await north.deliverNext(
    host(async (sent) => {
      request = sent;
      return 204;
    }),
  );
  expect(step).toMatchObject({ status: "done" });
  const headers = request?.headers ?? {};
  expect(headers["webhook-timestamp"]).toBe(String(Math.floor(clock.now().getTime() / 1000)));
  expect(headers["webhook-id"]).toBe(step.status === "done" ? step.deliveryId : null);
  const payload = new Webhook(secret).verify(request?.body ?? "", headers);
  expect(payload).toMatchObject({
    version: 1,
    deliveryId: headers["webhook-id"],
    data: event.data,
  });
});

test("a PermanentFailure skips retries and the retry policy is configurable", async () => {
  const clock = fakeClock();
  const { integrations } = await setup({
    clock,
    retry: { maxAttempts: 2, initialDelayMs: 1_000, maxDelayMs: 1_000, multiplier: 1 },
  });
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  await north.enqueue(event);
  clock.advance(1);
  await north.enqueue({ ...event, id: "invoice-2" });

  const rejecting: WebhookHost = {
    resolveKey: async () => {
      throw new PermanentFailure("Key revoked.");
    },
    send: async () => 204,
  };
  expect(await north.deliverNext(rejecting)).toMatchObject({ status: "failed" });

  expect(await north.deliverNext(host(async () => 503))).toMatchObject({ status: "retry" });
  expect(await north.deliverNext(host(async () => 503))).toEqual({ status: "idle" });
  clock.advance(1_000);
  expect(await north.deliverNext(host(async () => 503))).toMatchObject({ status: "failed" });
  const failures = (await north.listDeliveries()).items.map(
    ({ eventId, attempts, lastFailure }) => ({ eventId, attempts, lastFailure }),
  );
  expect(failures).toEqual([
    { eventId: "invoice-2", attempts: 2, lastFailure: "http" },
    { eventId: "invoice-1", attempts: 1, lastFailure: "permanent" },
  ]);
});

test("receiveWebhook records a receipt once inside the host transaction", async () => {
  const clock = fakeClock("2026-06-01T12:00:00.000Z");
  const { integrations, executor } = await setup({ clock });
  const timestamp = String(Math.floor(clock.now().getTime() / 1000));
  const body = JSON.stringify({
    version: 1,
    deliveryId: "d-1",
    eventId: "e-1",
    type: "posted",
    data: null,
  });
  const input = {
    source: "ledger",
    secret,
    id: "d-1",
    timestamp,
    signature: await signWebhook(secret, { id: "d-1", timestamp, body }),
    body: new TextEncoder().encode(body),
  };
  const north = integrations.forTenant("north");
  await expect(
    executor.transaction(async (tx) => {
      expect((await north.inTransaction(tx).receiveWebhook(input)).status).toBe("new");
      throw new Error("host effect failed");
    }),
  ).rejects.toThrow("host effect failed");
  expect((await north.receiveWebhook(input)).status).toBe("new");
  expect((await north.receiveWebhook(input)).status).toBe("duplicate");
  expect((await integrations.forTenant("south").receiveWebhook(input)).status).toBe("new");

  const changed = body.replace("null", "1");
  const resigned = {
    ...input,
    signature: await signWebhook(secret, { id: "d-1", timestamp, body: changed }),
    body: new TextEncoder().encode(changed),
  };
  await expect(north.receiveWebhook(resigned)).rejects.toMatchObject({ code: "RECEIPT_CONFLICT" });
  const forged = { ...input, signature: input.signature.replace(/.$/, "A") };
  const error = await north.receiveWebhook(forged).catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(IntegrationError);
  expect(isIntegrationError(error, "INVALID_SIGNATURE")).toBe(true);
});

test("delivery history pages with opaque cursors and lookups refuse other tenants", async () => {
  const { integrations } = await setup({ clock: fakeClock() });
  const north = integrations.forTenant("north");
  await north.createSubscription(subscription);
  for (const index of [1, 2, 3]) await north.enqueue({ ...event, id: `history-${index}` });

  const seen: string[] = [];
  let page = await north.listDeliveries({ limit: 2 });
  seen.push(...page.items.map(({ id }) => id));
  while (page.nextCursor !== null) {
    page = await north.listDeliveries({ limit: 2, cursor: page.nextCursor });
    seen.push(...page.items.map(({ id }) => id));
  }
  expect(new Set(seen).size).toBe(3);
  const [first = ""] = seen;
  // Reads answer another tenant's and an unknown delivery alike, with null (conventions §5).
  expect(await integrations.forTenant("south").getDelivery(first)).toBeNull();
  expect(await north.getDelivery("not-a-uuid")).toBeNull();
  expect(await north.getDelivery("00000000-0000-4000-8000-000000000000")).toBeNull();
  await expect(north.listDeliveries({ cursor: "bogus" })).rejects.toMatchObject({
    details: { path: "cursor", reason: "malformed" },
  });
  expect(await north.replay(first)).toEqual({ status: "already_queued" });
  expect(await north.deliverNext(host(async () => 204))).toMatchObject({ status: "done" });
  const delivered = (await north.listDeliveries({ status: "delivered" })).items[0]?.id ?? "";
  expect(await north.replay(delivered)).toEqual({ status: "queued" });
  expect(await north.getDelivery(delivered)).toMatchObject({ attempts: 0, totalAttempts: 1 });
});
