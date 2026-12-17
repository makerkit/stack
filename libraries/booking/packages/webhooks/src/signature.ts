const encoder = new TextEncoder();

/** Timestamp and signature headers attached to each delivery. */
export const WEBHOOK_TIMESTAMP_HEADER = "x-makerkit-booking-timestamp";
export const WEBHOOK_SIGNATURE_HEADER = "x-makerkit-booking-signature";

function signedBytes(timestamp: string, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = encoder.encode(`${timestamp}.`);
  const input = new Uint8Array(prefix.length + body.length);
  input.set(prefix);
  input.set(body, prefix.length);
  return input;
}

export async function importSecret(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

export async function signWebhook(
  key: CryptoKey,
  timestamp: string,
  body: Uint8Array,
): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, signedBytes(timestamp, body)));
  return `v1=${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Checks the exact request bytes using HMAC and a timestamp window (default five minutes). */
export async function verifyWebhookSignature(input: {
  secret: string;
  timestamp: string;
  signature: string;
  body: Uint8Array;
  /** Trusted Unix time in seconds. Defaults to the current time. */
  now?: number;
  /** Non-negative integer tolerance in seconds. Defaults to 300. */
  toleranceSeconds?: number;
}): Promise<boolean> {
  const { body, timestamp, signature, secret } = input;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? 300;
  if (
    typeof timestamp !== "string" ||
    !/^\d{1,15}$/.test(timestamp) ||
    typeof signature !== "string" ||
    !/^v1=[0-9a-f]{64}$/.test(signature) ||
    !(body instanceof Uint8Array) ||
    typeof secret !== "string" ||
    encoder.encode(secret).length < 32 ||
    !Number.isSafeInteger(now) ||
    !Number.isSafeInteger(tolerance) ||
    tolerance < 0 ||
    Math.abs(now - Number(timestamp)) > tolerance
  )
    return false;

  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(signature.slice(3 + index * 2, 5 + index * 2), 16);
  }
  const key = await importSecret(secret, "verify");
  return crypto.subtle.verify("HMAC", key, bytes, signedBytes(timestamp, body));
}
