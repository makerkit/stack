import { migrations } from "@makerkit/booking-postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import { getWorkerDatabaseUrl } from "@makerkit/booking-testing/integration";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, inject, it, vi } from "vite-plus/test";
import { createWebhookDispatcher } from "../../src/index.ts";
import type { WebhookEvent } from "../../src/index.ts";

const destination = {
  tenantId: "clinic",
  consumerId: "crm",
  endpoint: "https://example.test/events",
  secret: "a demonstration key with enough bytes",
};
const schema = "Webhook_Delivery";
const qualified = `"${schema}"`;
let pool: Pool;

beforeEach(async () => {
  pool = new Pool({ connectionString: await getWorkerDatabaseUrl(inject) });
  const connection = await pool.connect();
  try {
    await migrate({ executor: fromPg(connection), migrations, schema });
  } finally {
    connection.release();
  }
});

afterEach(async () => {
  vi.unstubAllGlobals();
  try {
    await pool.query(`DROP SCHEMA IF EXISTS ${qualified} CASCADE`);
  } finally {
    await pool.end();
  }
});

function worker() {
  return createWebhookDispatcher({
    schema,
    executor: { query: (sql, params) => pool.query(sql, params) },
  });
}

async function append(
  id: string,
  tenantId = "clinic",
  payload: WebhookEvent["payload"] = { city: "台北" },
) {
  await pool.query(
    `INSERT INTO ${qualified}.booking_events (tenant_id, id, booking_id, sequence, type, payload)
       VALUES ($1, $2, $2, 1, 'created', $3::jsonb)`,
    [tenantId, id, JSON.stringify(payload)],
  );
}

function body(options: RequestInit | undefined): WebhookEvent {
  return JSON.parse(new TextDecoder().decode(options?.body as Uint8Array)) as WebhookEvent;
}

it("delivers the stored creation status and preserves missing status from older writers", async () => {
  const legacy = {
    v: 1,
    startsAt: "2026-11-30T09:00:00.000Z",
    endsAt: "2026-11-30T09:30:00.000Z",
  };
  const payloads = [
    { ...legacy, status: "held" },
    legacy,
    { ...legacy, status: "pending" },
    { ...legacy, status: "confirmed" },
  ];
  for (const [index, payload] of payloads.entries()) {
    await append(`booking-${index}`, destination.tenantId, payload);
  }

  const sent: WebhookEvent[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      sent.push(body(options));
      return new Response(null, { status: 204 });
    }),
  );
  const dispatcher = worker();
  await dispatcher.initialize({ ...destination, start: "beginning" });
  expect(await dispatcher.dispatch(destination)).toEqual({ delivered: 4, status: "drained" });
  expect(sent.map(({ type, payload }) => ({ type, payload }))).toEqual(
    payloads.map((payload) => ({ type: "created", payload })),
  );
});

it("initializes and delivers independent cursors and never resets an existing one", async () => {
  const dispatcher = worker();
  await append("old");
  await append("foreign", "other");
  await dispatcher.initialize({ ...destination, start: "latest" });
  const all = { ...destination, consumerId: "audit" };
  await dispatcher.initialize({ ...all, start: "beginning" });
  await append("new");
  await dispatcher.initialize({ ...destination, start: "beginning" });

  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      const event = body(options);
      sent.push(`${event.tenantId}/${event.eventId}/${event.position}`);
      return new Response(null, { status: 200 });
    }),
  );
  expect(await dispatcher.dispatch(destination)).toEqual({ delivered: 1, status: "drained" });
  expect(await dispatcher.dispatch(all)).toEqual({ delivered: 2, status: "drained" });
  expect(sent).toEqual(["clinic/new/2", "clinic/old/1", "clinic/new/2"]);
  expect(await dispatcher.dispatch(all)).toEqual({ delivered: 0, status: "drained" });
});

it("fences a stale worker, permits another worker after expiry, and leaves network I/O outside the claim", async () => {
  const dispatcher = worker();
  await append("claimed");
  await dispatcher.initialize({ ...destination, start: "beginning" });

  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      sent.push(body(options).eventId);
      if (sent.length === 1) {
        entered();
        await release;
      }
      return new Response(null, { status: 204 });
    }),
  );

  const pending = dispatcher.dispatch(destination);
  try {
    await Promise.race([
      started,
      pending.then(() => {
        throw new Error("Expected a pending delivery");
      }),
    ]);
    expect(await dispatcher.dispatch(destination)).toEqual({ delivered: 0, status: "busy" });
    const cursor = await pool.query(
      `UPDATE ${qualified}.booking_webhook_cursors
         SET lease_until = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'
         WHERE tenant_id = $1 AND consumer_id = $2`,
      [destination.tenantId, destination.consumerId],
    );
    expect(cursor.rowCount).toBe(1);
    expect(await dispatcher.dispatch(destination)).toEqual({ delivered: 1, status: "drained" });
  } finally {
    finish();
    await pending.catch(() => {});
  }
  expect(await pending).toEqual({ delivered: 0, status: "lease_lost" });
  expect(sent).toEqual(["claimed", "claimed"]);
});

it("blocks subsequent events until retry succeeds and detects an integrity gap", async () => {
  const dispatcher = worker();
  await append("first");
  await append("second");
  await dispatcher.initialize({ ...destination, start: "beginning" });

  const sent: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      sent.push(body(options).eventId);
      return new Response(null, { status: sent.length === 1 ? 500 : 204 });
    }),
  );

  expect(await dispatcher.dispatch(destination)).toEqual({
    delivered: 0,
    status: "retry_scheduled",
  });
  expect(await dispatcher.dispatch(destination)).toEqual({
    delivered: 0,
    status: "retry_scheduled",
  });
  expect(sent).toEqual(["first"]);
  await pool.query(
    `UPDATE ${qualified}.booking_webhook_cursors SET retry_at = date_trunc('milliseconds', clock_timestamp()) - interval '1 second'`,
  );
  expect(await dispatcher.dispatch({ ...destination, limit: 1 })).toEqual({
    delivered: 1,
    status: "limit_reached",
  });
  expect(sent).toEqual(["first", "first"]);
  await pool.query(`DELETE FROM ${qualified}.booking_events WHERE id = 'second'`);
  await expect(dispatcher.dispatch(destination)).rejects.toMatchObject({ code: "outbox_gap" });
});

it("dispatches with the documented column grants and cannot edit events", async () => {
  const role = `"Webhook_${crypto.randomUUID().replaceAll("-", "")}"`;
  await append("restricted");
  await pool.query(`CREATE ROLE ${role}`);
  const session = await pool.connect();
  try {
    await session.query(`
      GRANT USAGE ON SCHEMA ${qualified} TO ${role};
      GRANT SELECT (tenant_id, last_position) ON ${qualified}.booking_event_heads TO ${role};
      GRANT SELECT (tenant_id, id, booking_id, sequence, outbox_position, occurred_at, type, payload)
        ON ${qualified}.booking_events TO ${role};
      GRANT SELECT ON ${qualified}.booking_webhook_cursors TO ${role};
      GRANT INSERT (tenant_id, consumer_id, position) ON ${qualified}.booking_webhook_cursors TO ${role};
      GRANT UPDATE (position, lease_token, lease_until, retry_at)
        ON ${qualified}.booking_webhook_cursors TO ${role};
      SET ROLE ${role};
    `);
    const dispatcher = createWebhookDispatcher({
      schema,
      executor: { query: (sql, params) => session.query(sql, params) },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await dispatcher.initialize({ ...destination, start: "beginning" });
    expect(await dispatcher.dispatch(destination)).toEqual({ delivered: 1, status: "drained" });
    await expect(session.query(`DELETE FROM ${qualified}.booking_events`)).rejects.toMatchObject({
      code: "42501",
    });
  } finally {
    await session.query("RESET ROLE");
    session.release();
    await pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
  }
});
