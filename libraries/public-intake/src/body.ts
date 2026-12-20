import { invalidInput } from "./errors.ts";

export type CappedBody =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: false;
      readonly reason: "declared_too_large" | "streamed_too_large" | "body_unreadable";
    };

/**
 * Reads at most `maxBytes` of the request body. A declared `Content-Length`
 * is only a cheap early refusal: a missing or falsely small one (a chunked
 * body) is caught by counting the streamed bytes, and the stream is cancelled
 * as soon as the cap is passed so a flood never reaches memory.
 */
export async function readCappedBody(req: Request, maxBytes: number): Promise<CappedBody> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw invalidInput("maxBytes", "not_non_negative_integer");
  }

  const declared = declaredLength(req.headers.get("content-length"));
  if (declared !== null && declared > maxBytes) {
    await cancelQuietly(req.body);
    return { ok: false, reason: "declared_too_large" };
  }

  if (req.body === null) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (req.bodyUsed) {
    return { ok: false, reason: "body_unreadable" };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = req.body.getReader();
  } catch {
    return { ok: false, reason: "body_unreadable" };
  }
  const chunks: Array<Uint8Array> = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!(value instanceof Uint8Array)) {
        await cancelQuietly(reader);
        return { ok: false, reason: "body_unreadable" };
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelQuietly(reader);
        return { ok: false, reason: "streamed_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    // a client abort or a broken stream: refuse, never throw to the route
    return { ok: false, reason: "body_unreadable" };
  }

  return { ok: true, bytes: concat(chunks, total) };
}

function declaredLength(header: string | null): number | null {
  if (header === null || !/^\d+$/.test(header.trim())) {
    return null;
  }
  const value = Number(header.trim());
  // a huge numeric header is still "over the cap"
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

async function cancelQuietly(
  target: ReadableStream | ReadableStreamDefaultReader | null,
): Promise<void> {
  if (target === null) {
    return;
  }
  try {
    await target.cancel();
  } catch {
    // the body is already refused: a cancellation fault changes nothing
  }
}

function concat(chunks: ReadonlyArray<Uint8Array>, total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
