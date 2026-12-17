import { StorageError } from "./index.ts";
import type {
  CompletionResult,
  Declaration,
  SignedPart,
  UploadedPart,
  UploadSession,
} from "./index.ts";
import { invalidInput, storageStatusError, storageUnreachable } from "./errors.ts";
import { digest } from "./hash.ts";

/** Hashes a file once to build its upload declaration. Pass the result to `transferFile`. */
export async function describeFile(
  file: Blob & { readonly name: string },
  options: { signal?: AbortSignal } = {},
): Promise<Declaration> {
  options.signal?.throwIfAborted();
  const content = await digest(file.stream(), options.signal);
  return { name: file.name, mediaType: file.type || "application/octet-stream", ...content };
}

/** The host endpoints `transferFile` calls, each forwarding to the matching `FilesClient` method. */
export interface UploadClient {
  resume(input: {
    id: string;
    sha256: string;
  }): Promise<{ session: UploadSession; parts: UploadedPart[] }>;
  signPart(input: { id: string; sha256: string; number: number }): Promise<SignedPart>;
  complete(input: { id: string }): Promise<CompletionResult>;
}

/** Upload progress, reported after each part. */
export interface TransferProgress {
  /** Parts storage already held from an earlier attempt. */
  readonly reusedParts: number;
  /** Parts that are stored now, reused ones included. */
  readonly completedParts: number;
  readonly totalParts: number;
}

/** Options for {@link transferFile}. */
export interface TransferOptions {
  readonly file: Blob;
  /** The output of `describeFile` for this file, so its bytes are hashed only once. */
  readonly declaration: Declaration;
  /** The upload session ID returned by `start`. */
  readonly id: string;
  readonly client: UploadClient;
  /** Parts uploaded at once, 1–16. Defaults to 4. */
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: TransferProgress) => void;
}

/**
 * Uploads the parts storage does not hold yet and completes the upload. Resolves with
 * `verifying` until the server's verification worker has accepted the bytes.
 */
export async function transferFile(options: TransferOptions): Promise<CompletionResult> {
  const { file, declaration, id, client, signal } = options;
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw invalidInput("concurrency", "out_of_range");
  }
  if (declaration.size !== file.size) throw invalidInput("declaration.size", "file_mismatch");
  const { sha256 } = declaration;

  signal?.throwIfAborted();
  const { session, parts } = await client.resume({ id, sha256 });
  signal?.throwIfAborted();
  if (session.status !== "uploading") return session;

  const partOffset = (number: number) => (number - 1) * session.partSize;
  const partSize = (number: number) => Math.min(session.partSize, file.size - partOffset(number));
  // A stored part is reused only when its size matches this file's slice; anything else is re-sent.
  const reused = new Set(
    parts.filter(({ number, size }) => size === partSize(number)).map(({ number }) => number),
  );
  const pending: number[] = [];
  for (let number = 1; number <= session.partCount; number++) {
    if (!reused.has(number)) pending.push(number);
  }

  const progress = { reusedParts: reused.size, completedParts: reused.size };
  const report = () => options.onProgress?.({ ...progress, totalParts: session.partCount });
  report();
  let failed = false;

  async function upload(number: number) {
    const offset = partOffset(number);
    const body = file.slice(offset, offset + session.partSize);
    const signed = await client.signPart({ id, number, sha256 });
    signal?.throwIfAborted();
    if (failed) return;
    let response: Response;
    try {
      response = await fetch(signed.url, {
        method: "PUT",
        body,
        headers: signed.headers,
        signal: signal ?? null,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw storageUnreachable("PUT", error);
    }
    await response.body?.cancel();
    if (failed || signal?.aborted) return;
    if (!response.ok) throw storageStatusError(response.status, "PUT");
    if (!response.headers.get("ETag")) {
      throw new StorageError("STORAGE_INVALID_RESPONSE", "Storage omitted the part ETag.", {
        details: { reason: "etag" },
      });
    }
    progress.completedParts += 1;
    report();
  }

  // Each lane takes the next pending part, so at most `concurrency` PUTs run at once.
  // Only PUTs already in flight can finish after a failure. They stop reporting progress.
  let next = 0;
  async function lane() {
    while (!failed && next < pending.length) {
      signal?.throwIfAborted();
      const number = pending[next++];
      if (number === undefined) return;
      try {
        await upload(number);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, lane));

  signal?.throwIfAborted();
  return client.complete({ id });
}
