import { validateId } from "@makerkit/stack-kit";
import { IntegrationError, invalidInput } from "./errors.ts";

/**
 * A Standard Webhooks signing secret: `whsec_` followed by base64, as the spec and its
 * reference libraries write it (bare base64 is accepted too), or the raw key bytes.
 */
export type WebhookSecret = string | Uint8Array;

/** Why {@link verifyWebhook} rejected a request, reported as `details.reason`. */
export type WebhookRejection =
  | "malformed_id"
  | "malformed_timestamp"
  | "timestamp_out_of_range"
  | "malformed_signature"
  | "signature_mismatch";

/** The three Standard Webhooks headers of one request. */
export interface WebhookSignatureInput {
  /** `webhook-id`: the message ID, stable across retries. */
  readonly id: string;
  /** `webhook-timestamp`: whole Unix seconds. */
  readonly timestamp: string;
  /** The exact request body. */
  readonly body: string | Uint8Array;
}

/** What {@link verifyWebhook} checks. */
export interface WebhookVerificationInput extends WebhookSignatureInput {
  /** `webhook-signature`: one or more space-separated `v1,<base64>` signatures. */
  readonly signature: string;
}

/** Options for {@link verifyWebhook}. */
export interface WebhookVerificationOptions {
  /** The receiver's current time. Defaults to the host clock. */
  readonly now?: Date | string;
  /** Accepted clock skew in either direction, in seconds. Defaults to 300. */
  readonly toleranceSeconds?: number;
}

const SECRET_PREFIX = "whsec_";
// The Standard Webhooks spec recommends secrets of 24 to 64 random bytes.
const MINIMUM_SECRET_BYTES = 24;
const SIGNATURE_VERSION = "v1,";
const SIGNATURE_BYTES = 32;
const DEFAULT_TOLERANCE_SECONDS = 300;
const encoder = new TextEncoder();

function decodeBase64(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Decodes a secret, refusing anything shorter than the spec's minimum. */
function secretBytes(secret: unknown): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer> | null;
  if (secret instanceof Uint8Array) {
    bytes = new Uint8Array(secret);
  } else if (typeof secret === "string") {
    const text = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
    bytes = decodeBase64(text);
    if (!bytes) throw invalidInput("secret", "malformed");
  } else {
    throw invalidInput("secret", "not_bytes_or_string");
  }
  if (bytes.length < MINIMUM_SECRET_BYTES) throw invalidInput("secret", "too_short");
  return bytes;
}

function importKey(secret: WebhookSecret, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    secretBytes(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

/** The signed content is `<id>.<timestamp>.<body>`, binding the signature to one message and time. */
function signedContent(id: string, timestamp: string, body: string | Uint8Array) {
  const prefix = encoder.encode(`${id}.${timestamp}.`);
  const raw = typeof body === "string" ? encoder.encode(body) : body;
  const content = new Uint8Array(prefix.length + raw.length);
  content.set(prefix);
  content.set(raw, prefix.length);
  return content;
}

function rejected(reason: WebhookRejection): IntegrationError {
  return new IntegrationError("INVALID_SIGNATURE", "The webhook signature is not valid.", {
    details: { reason },
  });
}

function assertSignatureInput(input: WebhookSignatureInput): void {
  if (typeof input?.id !== "string") throw invalidInput("id", "not_string");
  if (typeof input.timestamp !== "string") throw invalidInput("timestamp", "not_string");
  if (typeof input.body !== "string" && !(input.body instanceof Uint8Array)) {
    throw invalidInput("body", "not_string_or_bytes");
  }
}

/** Accepts whole Unix seconds without leading zeros. */
function parseTimestamp(timestamp: string): number | null {
  return /^(0|[1-9][0-9]{0,12})$/.test(timestamp) ? Number(timestamp) : null;
}

function parseNow(now: Date | string | undefined): number {
  const time = now === undefined ? Date.now() : new Date(now).getTime();
  if (Number.isNaN(time)) throw invalidInput("now", "invalid_date");
  return Math.floor(time / 1000);
}

/**
 * Creates a random Standard Webhooks secret (`whsec_` plus base64 of 32 bytes). Store it in
 * your vault and share it with the receiver.
 */
export function generateWebhookSecret(): string {
  return SECRET_PREFIX + encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Signs a message the Standard Webhooks way: base64 HMAC-SHA256 of `id.timestamp.body`,
 * returned as the `webhook-signature` value `v1,<base64>`.
 */
export async function signWebhook(
  secret: WebhookSecret,
  input: WebhookSignatureInput,
): Promise<string> {
  assertSignatureInput(input);
  const { id, timestamp, body } = input;
  if (validateId(id) !== null) throw invalidInput("id", "malformed");
  if (parseTimestamp(timestamp) === null) throw invalidInput("timestamp", "malformed");
  const key = await importKey(secret, "sign");
  const signature = await crypto.subtle.sign("HMAC", key, signedContent(id, timestamp, body));
  return SIGNATURE_VERSION + encodeBase64(new Uint8Array(signature));
}

/**
 * Verifies a Standard Webhooks request against the raw body. Resolves when one of the
 * `v1` signatures matches and the timestamp is within tolerance; otherwise throws
 * `IntegrationError` `INVALID_SIGNATURE` with `details.reason`. Values of the wrong type,
 * such as a missing header passed through as `null`, throw `INVALID_INPUT`.
 */
export async function verifyWebhook(
  secret: WebhookSecret,
  input: WebhookVerificationInput,
  options: WebhookVerificationOptions = {},
): Promise<void> {
  const now = parseNow(options.now);
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!Number.isSafeInteger(tolerance) || tolerance < 0) {
    throw invalidInput("toleranceSeconds", "not_non_negative_integer");
  }
  assertSignatureInput(input);
  if (typeof input.signature !== "string") throw invalidInput("signature", "not_string");
  const key = await importKey(secret, "verify");

  const { id, timestamp, signature, body } = input;
  if (validateId(id) !== null) throw rejected("malformed_id");
  const seconds = parseTimestamp(timestamp);
  if (seconds === null) throw rejected("malformed_timestamp");
  if (Math.abs(now - seconds) > tolerance) throw rejected("timestamp_out_of_range");

  // Several signatures let a sender rotate secrets; other versions are ignored.
  const candidates = signature
    .split(" ")
    .filter((entry) => entry.startsWith(SIGNATURE_VERSION))
    .map((entry) => decodeBase64(entry.slice(SIGNATURE_VERSION.length)))
    .filter((bytes) => bytes?.length === SIGNATURE_BYTES);
  if (candidates.length === 0) throw rejected("malformed_signature");

  const content = signedContent(id, timestamp, body);
  for (const candidate of candidates) {
    // crypto.subtle.verify compares in constant time.
    if (candidate && (await crypto.subtle.verify("HMAC", key, candidate, content))) return;
  }
  throw rejected("signature_mismatch");
}
