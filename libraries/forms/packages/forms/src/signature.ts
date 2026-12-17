const MAX_VERIFICATION_SECRETS = 3;

function keyFor(secret: unknown, name: string, usages: ("sign" | "verify")[]) {
  const bytes = typeof secret === "string" ? new TextEncoder().encode(secret) : null;
  if (!bytes || bytes.length < 32) {
    throw new TypeError(`Forms ${name} must contain at least 32 bytes.`);
  }

  let imported: ReturnType<typeof crypto.subtle.importKey> | undefined;
  return () => {
    imported ??= crypto.subtle.importKey(
      "raw",
      bytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      usages,
    );
    return imported;
  };
}

function signatureBytes(signature: unknown) {
  if (typeof signature !== "string" || signature.length !== 64 || !/^[a-f0-9]+$/.test(signature)) {
    return null;
  }
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(signature.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function createSignatureService(secret: string, additional: readonly string[] = []) {
  const active = keyFor(secret, "receiptSecret", ["sign", "verify"]);
  if (!Array.isArray(additional) || additional.length > MAX_VERIFICATION_SECRETS) {
    throw new TypeError(`Forms supports at most ${MAX_VERIFICATION_SECRETS} verification secrets.`);
  }

  const otherSecrets = new Set<unknown>(additional);
  otherSecrets.delete(secret);
  const verifiers = [active];
  for (const key of otherSecrets) {
    verifiers.push(keyFor(key, "receiptVerificationSecrets entry", ["verify"]));
  }
  const encoder = new TextEncoder();

  return {
    forPayload(payload: unknown) {
      const message = encoder.encode(JSON.stringify(payload));
      return {
        async sign() {
          const bytes = await crypto.subtle.sign("HMAC", await active(), message);
          return Array.from(new Uint8Array(bytes), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join("");
        },
        async verify(signature: unknown) {
          const bytes = signatureBytes(signature);
          if (!bytes) return false;

          for (const key of verifiers) {
            if (await crypto.subtle.verify("HMAC", await key(), bytes, message)) return true;
          }
          return false;
        },
      };
    },
  };
}
