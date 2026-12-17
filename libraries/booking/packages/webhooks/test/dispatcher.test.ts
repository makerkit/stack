import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createWebhookDispatcher,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "../src/index.ts";

const destination = {
  tenantId: "clinic",
  consumerId: "crm",
  endpoint: "https://example.test/events",
  secret: "a demonstration key with enough bytes",
};
const claim = {
  status: "claimed",
  event_id: "event",
  booking_id: "booking",
  sequence: 1,
  outbox_position: "9007199254740993",
  occurred_at: "2026-11-19T11:00:00.000Z",
  type: "created",
  payload: { location: "台北" },
};

afterEach(() => vi.unstubAllGlobals());

describe("dispatcher", () => {
  it("initializes the requested cursor with parameterized identifiers and an explicit starting point", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [] });
    const worker = createWebhookDispatcher({ executor: { query }, schema: "Custom_Booking" });
    expect(query).not.toHaveBeenCalled();
    await worker.initialize({ ...destination, start: "latest" });
    await worker.initialize({ ...destination, start: "beginning" });
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('"Custom_Booking".booking_webhook_cursors'),
      ["clinic", "crm", true],
    );
    expect(query).toHaveBeenNthCalledWith(2, expect.any(String), ["clinic", "crm", false]);
  });

  it("sends the exact signed bytes and acknowledges the same bigint position and fence", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [claim] })
      .mockResolvedValueOnce({ rows: [{ settled: true }] })
      .mockResolvedValueOnce({ rows: [{ status: "drained" }] });
    const send = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      expect(query).toHaveBeenCalledTimes(1);
      expect(options).toMatchObject({ method: "POST", redirect: "error" });
      const body = options?.body as Uint8Array;
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      expect(parsed).toEqual({
        version: 1,
        tenantId: "clinic",
        eventId: "event",
        bookingId: "booking",
        sequence: 1,
        position: "9007199254740993",
        occurredAt: claim.occurred_at,
        type: "created",
        payload: { location: "台北" },
      });
      const headers = new Headers(options?.headers);
      await expect(
        verifyWebhookSignature({
          body,
          secret: destination.secret,
          timestamp: headers.get(WEBHOOK_TIMESTAMP_HEADER)!,
          signature: headers.get(WEBHOOK_SIGNATURE_HEADER)!,
        }),
      ).resolves.toBe(true);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", send);
    const worker = createWebhookDispatcher({ executor: { query } });
    await expect(worker.dispatch(destination)).resolves.toEqual({
      delivered: 1,
      status: "drained",
    });
    expect(send).toHaveBeenCalledOnce();
    const fence: unknown = query.mock.calls[0]?.[1]?.[2];
    expect(fence).toEqual(expect.any(String));
    expect(query).toHaveBeenNthCalledWith(2, expect.any(String), [
      "clinic",
      "crm",
      fence,
      "9007199254740993",
      null,
    ]);
  });

  it.each([false, true])(
    "schedules failure without advancing on a rejected HTTP connection (%s)",
    async (reject) => {
      const query = vi
        .fn()
        .mockResolvedValueOnce({ rows: [claim] })
        .mockResolvedValueOnce({ rows: [{ settled: true }] });
      const send = vi.fn<typeof fetch>();
      if (reject) send.mockRejectedValue(new Error("secret URL"));
      else send.mockResolvedValue(new Response("sensitive body", { status: 503 }));
      vi.stubGlobal("fetch", send);
      const worker = createWebhookDispatcher({ executor: { query }, retryDelayMs: 1250 });
      await expect(worker.dispatch(destination)).resolves.toEqual({
        delivered: 0,
        status: "retry_scheduled",
      });
      expect(query.mock.calls[1]?.[1]).toMatchObject([
        "clinic",
        "crm",
        expect.any(String),
        claim.outbox_position,
        1250,
      ]);
    },
  );

  it.each([false, true])(
    "distinguishes a stale acknowledgement and the batch limit (%s)",
    async (settled) => {
      const query = vi
        .fn()
        .mockResolvedValueOnce({ rows: [claim] })
        .mockResolvedValueOnce({ rows: settled ? [{ settled: true }] : [] });
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
      const worker = createWebhookDispatcher({ executor: { query } });
      await expect(worker.dispatch({ ...destination, limit: 1 })).resolves.toEqual({
        delivered: settled ? 1 : 0,
        status: settled ? "limit_reached" : "lease_lost",
      });
      expect(query).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["busy", "retry_scheduled", "drained"] as const)(
    "returns %s without posting",
    async (status) => {
      const query = vi.fn().mockResolvedValue({ rows: [{ status }] });
      const send = vi.fn();
      vi.stubGlobal("fetch", send);
      await expect(
        createWebhookDispatcher({ executor: { query } }).dispatch(destination),
      ).resolves.toEqual({ delivered: 0, status });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    [[], "cursor_missing"],
    [[{ status: "gap" }], "outbox_gap"],
    [[{ ...claim, outbox_position: 123 }], "storage_failed"],
  ])("rejects an invalid claim %j", async (rows, code) => {
    const query = vi.fn().mockResolvedValue({ rows });
    await expect(
      createWebhookDispatcher({ executor: { query } }).dispatch(destination),
    ).rejects.toMatchObject({ code });
  });

  it("sanitizes storage failures and rejects invalid destinations before claiming", async () => {
    const query = vi.fn().mockRejectedValue(new Error("postgres://user:password@localhost"));
    const worker = createWebhookDispatcher({ executor: { query } });
    for (const endpoint of [
      "no URL",
      "http://example.test",
      "https://secret:secret@example.test",
      "https://example.test/#hi",
    ]) {
      await expect(worker.dispatch({ ...destination, endpoint })).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(worker.dispatch({ ...destination, limit: 101 })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(worker.dispatch({ ...destination, secret: "short" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      worker.dispatch({ ...destination, tenantId: "bad\u0000id" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      worker.initialize({ ...destination, start: "unknown" as "latest" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(query).not.toHaveBeenCalled();
    await expect(worker.dispatch(destination)).rejects.toThrow(
      "Booking outbox storage operation failed.",
    );
    expect(() => createWebhookDispatcher({ executor: { query }, schema: 'bad"schema' })).toThrow(
      "Expected a booking schema",
    );
    expect(() => createWebhookDispatcher({ executor: { query }, schema: "public" })).toThrow(
      "Expected a booking schema",
    );
    expect(() => createWebhookDispatcher({ executor: { query }, timeoutMs: 0 })).toThrow(
      "outside its supported range",
    );
  });
});
