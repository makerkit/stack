import { Webhook } from "standardwebhooks";
import { expect, test } from "vite-plus/test";
import {
  generateWebhookSecret,
  IntegrationError,
  isIntegrationError,
  signWebhook,
  verifyWebhook,
} from "../src/index.ts";

// The Standard Webhooks specification's own example.
const specSecret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
const specMessage = {
  id: "msg_p5jXN8AQM9LWM0D4loKWxJek",
  timestamp: "1614265330",
  body: '{"test": 2432232314}',
};
const specSignature = "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=";

function nowSeconds(): string {
  return String(Math.floor(Date.now() / 1000));
}

test("signs id.timestamp.body as v1,<base64> like the specification example", async () => {
  expect(await signWebhook(specSecret, specMessage)).toBe(specSignature);
  // Raw key bytes and bare base64 name the same secret.
  const bytes = Uint8Array.from(atob("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"), (c) => c.charCodeAt(0));
  expect(await signWebhook(bytes, specMessage)).toBe(specSignature);
  expect(await signWebhook("MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", specMessage)).toBe(specSignature);
});

test("the standardwebhooks reference verifier accepts our signature", async () => {
  const secret = generateWebhookSecret();
  const message = { id: "delivery-1", timestamp: nowSeconds(), body: '{"data":"é"}' };
  const headers = {
    "webhook-id": message.id,
    "webhook-timestamp": message.timestamp,
    "webhook-signature": await signWebhook(secret, message),
  };
  expect(new Webhook(secret).verify(message.body, headers)).toEqual({ data: "é" });
  // A tampered body fails the reference verifier, so the check above is not vacuous.
  expect(() => new Webhook(secret).verify('{"data":"e"}', headers)).toThrow();
});

test("verifyWebhook accepts the standardwebhooks reference signer", async () => {
  const secret = generateWebhookSecret();
  const body = new TextEncoder().encode('{"amount":3}');
  const at = new Date();
  const signature = new Webhook(secret).sign("msg_1", at, body);
  const timestamp = String(Math.floor(at.getTime() / 1000));
  await expect(verifyWebhook(secret, { id: "msg_1", timestamp, signature, body })).resolves.toBe(
    undefined,
  );
  await expect(
    verifyWebhook(secret, { id: "msg_2", timestamp, signature, body }),
  ).rejects.toMatchObject({ code: "INVALID_SIGNATURE", details: { reason: "signature_mismatch" } });
});

test("enforces both timestamp bounds and accepts any of several signatures", async () => {
  const message = { ...specMessage, signature: specSignature };
  const at = (delta: number) => new Date((Number(specMessage.timestamp) + delta) * 1000);
  for (const delta of [-300, 0, 300]) {
    await expect(verifyWebhook(specSecret, message, { now: at(delta) })).resolves.toBeUndefined();
  }
  for (const delta of [-301, 301]) {
    await expect(verifyWebhook(specSecret, message, { now: at(delta) })).rejects.toMatchObject({
      details: { reason: "timestamp_out_of_range" },
    });
  }
  const rotated = { ...message, signature: `v1,${btoa("x".repeat(32))} v2,abc ${specSignature}` };
  await expect(verifyWebhook(specSecret, rotated, { now: at(0) })).resolves.toBeUndefined();
  for (const [edit, reason] of [
    [{ signature: specSignature.replace("v1,", "v1=") }, "malformed_signature"],
    [{ timestamp: "01614265330" }, "malformed_timestamp"],
    [{ id: "" }, "malformed_id"],
    [{ body: '{"test": 2432232315}' }, "signature_mismatch"],
  ] as const) {
    const error = await verifyWebhook(specSecret, { ...message, ...edit }, { now: at(0) }).catch(
      (caught: unknown) => caught,
    );
    expect(isIntegrationError(error, "INVALID_SIGNATURE")).toBe(true);
    expect(error).toMatchObject({ name: "IntegrationError", details: { reason } });
  }
});

test("refuses headers, bodies and secrets of the wrong type as invalid input", async () => {
  const message = { ...specMessage, signature: specSignature };
  // Untyped callers commonly pass a missing header through as null or undefined.
  for (const edit of [
    { signature: null },
    { signature: undefined },
    { timestamp: null },
    { timestamp: 1614265330 },
    { id: undefined },
    { body: null },
    { body: { data: 1 } },
  ]) {
    const input = { ...message, ...edit } as unknown as typeof message;
    await expect(verifyWebhook(specSecret, input)).rejects.toThrow(IntegrationError);
    await expect(verifyWebhook(specSecret, input)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  await expect(signWebhook(new Uint8Array(23), specMessage)).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "secret", reason: "too_short" },
  });
  await expect(signWebhook("whsec_not base64!", specMessage)).rejects.toMatchObject({
    details: { path: "secret", reason: "malformed" },
  });
  expect(generateWebhookSecret()).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
});
