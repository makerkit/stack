import { createStore } from "./store.ts";
import {
  importSecret,
  signWebhook,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "./signature.ts";
import { WebhookError } from "./types.ts";
import type { WebhookConsumer, WebhookDispatcher, WebhookDispatcherOptions } from "./types.ts";

export {
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "./signature.ts";
export { WebhookError } from "./types.ts";
export type {
  WebhookConsumer,
  WebhookDestination,
  WebhookDispatcher,
  WebhookDispatcherOptions,
  WebhookDispatchResult,
  WebhookErrorCode,
  WebhookEvent,
  WebhookExecutor,
} from "./types.ts";

const utf8 = new TextEncoder();

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new WebhookError("invalid_input", "Webhook option is outside its supported range.");
  }
  return value;
}

function consumer(input: WebhookConsumer): WebhookConsumer {
  const { tenantId, consumerId } = input;
  for (const value of [tenantId, consumerId]) {
    if (
      typeof value !== "string" ||
      !value ||
      value.includes("\u0000") ||
      /[\uD800-\uDFFF]/u.test(value) ||
      utf8.encode(value).length > 255
    ) {
      throw new WebhookError(
        "invalid_input",
        "Expected a non-empty tenant and consumer ID of at most 255 UTF-8 bytes.",
      );
    }
  }
  return { tenantId, consumerId };
}

function endpointUrl(endpoint: string): URL {
  try {
    const url = new URL(endpoint);
    if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url;
  } catch {
    // Avoid echoing any URL or credentials in diagnostics.
  }
  throw new WebhookError(
    "invalid_input",
    "Expected an HTTPS webhook endpoint without credentials or a fragment.",
  );
}

async function send(
  endpoint: URL,
  timeoutMs: number,
  key: CryptoKey,
  body: Uint8Array<ArrayBuffer>,
) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await signWebhook(key, timestamp, body);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "content-type": "application/json",
        [WEBHOOK_TIMESTAMP_HEADER]: timestamp,
        [WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      body,
    });
    void response.body?.cancel().catch(() => {});
    return response.ok;
  } catch {
    return false;
  }
}

/** Creates a dispatcher over the PostgreSQL booking outbox. Construction performs no I/O. */
export function createWebhookDispatcher(options: WebhookDispatcherOptions): WebhookDispatcher {
  const { executor, schema = "booking" } = options;
  if (
    typeof schema !== "string" ||
    !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(schema) ||
    /^(public$|information_schema$|pg_)/i.test(schema) ||
    typeof executor?.query !== "function"
  ) {
    throw new WebhookError("invalid_input", "Expected a booking schema and a PostgreSQL executor.");
  }
  const timeoutMs = bounded(options.timeoutMs, 10_000, 1, 60_000);
  const retryDelayMs = bounded(options.retryDelayMs, 30_000, 1, 3_600_000);
  const leaseMs = timeoutMs + 20_000;
  const store = createStore(executor, schema);

  return {
    async initialize(input) {
      const { tenantId, consumerId } = consumer(input);
      if (input.start !== "beginning" && input.start !== "latest") {
        throw new WebhookError(
          "invalid_input",
          "Select beginning or latest for the initial cursor.",
        );
      }
      await store.initialize(tenantId, consumerId, input.start === "latest");
    },

    async dispatch(input) {
      const { tenantId, consumerId } = consumer(input);
      const endpoint = endpointUrl(input.endpoint);
      if (typeof input.secret !== "string" || utf8.encode(input.secret).length < 32) {
        throw new WebhookError(
          "invalid_input",
          "Webhook secrets must contain at least 32 UTF-8 bytes.",
        );
      }
      const limit = bounded(input.limit, 20, 1, 100);
      const key = await importSecret(input.secret, "sign");

      let delivered = 0;
      while (delivered < limit) {
        const token = crypto.randomUUID();
        const claim = await store.claim(tenantId, consumerId, token, leaseMs);
        if (claim.status !== "claimed") return { delivered, status: claim.status };

        const body = utf8.encode(JSON.stringify(claim.event));
        const sent = await send(endpoint, timeoutMs, key, body);
        const settled = await store.settle(
          tenantId,
          consumerId,
          token,
          claim.event.position,
          sent ? null : retryDelayMs,
        );
        if (!settled) return { delivered, status: "lease_lost" };
        if (!sent) return { delivered, status: "retry_scheduled" };
        delivered++;
      }
      return { delivered, status: "limit_reached" };
    },
  };
}
