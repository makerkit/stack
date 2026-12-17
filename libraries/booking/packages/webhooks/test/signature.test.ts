import { createHmac } from "node:crypto";
import { expect, it } from "vite-plus/test";
import { verifyWebhookSignature } from "../src/index.ts";
import { importSecret, signWebhook } from "../src/signature.ts";

it("matches an independent HMAC implementation and verifies raw UTF-8, key and freshness", async () => {
  const secret = "0123456789abcdef0123456789abcdef";
  const rotated = "fedcba9876543210fedcba9876543210";
  const timestamp = "1795086000";
  const body = new TextEncoder().encode('{"name":"台北"}');
  const hex = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  const signature = `v1=${hex}`;
  const key = await importSecret(secret, "sign");
  expect(await signWebhook(key, timestamp, body)).toBe(signature);
  const input = { secret, timestamp, body, signature, now: 1795086300 };
  expect(await verifyWebhookSignature(input)).toBe(true);
  expect(await verifyWebhookSignature({ ...input, now: 1795086301 })).toBe(false);
  expect(await verifyWebhookSignature({ ...input, now: 1795085699 })).toBe(false);
  expect(
    await verifyWebhookSignature({ ...input, body: new TextEncoder().encode('{"name": "台北"}') }),
  ).toBe(false);
  expect(await verifyWebhookSignature({ ...input, secret: rotated })).toBe(false);
  expect(await verifyWebhookSignature({ ...input, toleranceSeconds: -1 })).toBe(false);
  expect(await verifyWebhookSignature({ ...input, timestamp: "1795086000.0" })).toBe(false);
  expect(await verifyWebhookSignature({ ...input, signature: `v2=${hex}` })).toBe(false);
  expect(await verifyWebhookSignature({ ...input, body: "raw" as unknown as Uint8Array })).toBe(
    false,
  );
  expect(
    await verifyWebhookSignature({
      ...input,
      signature: { toString: () => signature } as unknown as string,
    }),
  ).toBe(false);
});
