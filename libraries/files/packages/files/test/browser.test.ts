import { afterEach, expect, test, vi } from "vite-plus/test";
import { describeFile, transferFile } from "../src/browser.ts";
import type { UploadClient } from "../src/browser.ts";
import { isStorageError } from "../src/index.ts";
import type { UploadedPart } from "../src/index.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

const expiresAt = new Date(0).toISOString();

/** A client whose session splits the file into `partSize`-byte parts. */
function fakeClient(file: Blob, partSize: number, stored = new Map<number, number>()) {
  const partCount = Math.ceil(file.size / partSize);
  const signed: number[] = [];
  const client = {
    async resume() {
      const parts: UploadedPart[] = [...stored].map(([number, size]) => ({
        number,
        size,
        etag: String(number),
      }));
      return {
        session: { id: "upload", partSize, partCount, expiresAt, status: "uploading" as const },
        parts,
      };
    },
    async signPart({ number }: { number: number }) {
      signed.push(number);
      return { url: `https://storage.example/parts/${number}`, headers: {}, expiresAt };
    },
    complete: vi.fn(async () => ({ status: "verifying" as const })),
  } satisfies UploadClient;
  return { client, signed, stored };
}

/** Stubs `fetch` as storage that records part sizes, optionally holding each PUT. */
function stubStorage(stored: Map<number, number>, hold?: (number: number) => Promise<void>) {
  let inFlight = 0;
  let maxInFlight = 0;
  vi.stubGlobal("fetch", async (url: string, input: RequestInit) => {
    const number = Number(url.split("/").at(-1));
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await hold?.(number);
      stored.set(number, (input.body as Blob).size);
      return new Response(null, { headers: { ETag: String(number) } });
    } finally {
      inFlight -= 1;
    }
  });
  return { maxInFlight: () => maxInFlight };
}

test("identical name and byte length do not hide a changed file", async () => {
  const first = await describeFile(new File(["alpha"], "same.csv"));
  const changed = await describeFile(new File(["bravo"], "same.csv"));
  expect(changed.name).toBe(first.name);
  expect(changed.size).toBe(first.size);
  expect(changed.sha256).not.toBe(first.sha256);
});

test("transferFile hashes once: it uses the describeFile declaration and never rereads the file", async () => {
  const file = new File(["0123456789"], "data.bin");
  const declaration = await describeFile(file);
  const stream = vi.spyOn(file, "stream");
  const { client } = fakeClient(file, 4);
  stubStorage(new Map());
  await expect(transferFile({ file, declaration, id: "upload", client })).resolves.toEqual({
    status: "verifying",
  });
  expect(stream).not.toHaveBeenCalled();
});

test("a declaration for other bytes is refused before any request", async () => {
  const file = new File(["0123456789"], "data.bin");
  const declaration = await describeFile(new File(["short"], "data.bin"));
  const { client } = fakeClient(file, 4);
  const resume = vi.spyOn(client, "resume");
  await expect(transferFile({ file, declaration, id: "upload", client })).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "declaration.size", reason: "file_mismatch" },
  });
  expect(resume).not.toHaveBeenCalled();
});

test("a completed upload resumes without sending parts", async () => {
  const file = new File(["alpha"], "same.csv");
  const declaration = await describeFile(file);
  const identity = { id: "stable", etag: "identity", size: file.size, sha256: declaration.sha256 };
  const unexpected = () => Promise.reject(new Error("Already completed"));
  await expect(
    transferFile({
      file,
      declaration,
      id: identity.id,
      client: {
        async resume() {
          const session = { id: identity.id, partSize: 5, partCount: 1, expiresAt };
          return { session: { ...session, status: "ready", identity }, parts: [] };
        },
        signPart: unexpected,
        complete: unexpected,
      },
    }),
  ).resolves.toEqual({
    id: identity.id,
    partSize: 5,
    partCount: 1,
    expiresAt,
    status: "ready",
    identity,
  });
});

test("uploads at most `concurrency` parts at once, four by default", async () => {
  const file = new File([new Uint8Array(10 * 4)], "parts.bin");
  const declaration = await describeFile(file);
  for (const [concurrency, expected] of [
    [undefined, 4],
    [2, 2],
  ] as const) {
    const { client, stored } = fakeClient(file, 4);
    const storage = stubStorage(stored, () => new Promise((resolve) => setTimeout(resolve, 5)));
    await transferFile({
      file,
      declaration,
      id: "upload",
      client,
      ...(concurrency === undefined ? {} : { concurrency }),
    });
    expect(storage.maxInFlight()).toBe(expected);
    expect([...stored.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(client.complete).toHaveBeenCalledOnce();
  }
});

test("resumes a three-part upload after the client disconnects following the first PUT", async () => {
  const file = new File([new Uint8Array(2 * 4 + 3)], "inspection.evidence");
  const declaration = await describeFile(file);
  const { client, signed, stored } = fakeClient(file, 4);
  stubStorage(stored);
  const controller = new AbortController();

  await expect(
    transferFile({
      file,
      declaration,
      id: "upload",
      client,
      concurrency: 1,
      signal: controller.signal,
      onProgress: ({ completedParts }) => {
        if (completedParts === 1) controller.abort();
      },
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect([...stored.keys()]).toEqual([1]);

  const progress: number[] = [];
  await transferFile({
    file,
    declaration,
    id: "upload",
    client,
    onProgress: ({ reusedParts, completedParts }) => {
      expect(reusedParts).toBe(1);
      progress.push(completedParts);
    },
  });
  expect(signed).toEqual([1, 2, 3]);
  expect(progress).toEqual([1, 2, 3]);
  expect([...stored.values()]).toEqual([4, 4, 3]);
});

test("a failed part PUT throws StorageError and stops the other lanes", async () => {
  const file = new File([new Uint8Array(4 * 8)], "parts.bin");
  const declaration = await describeFile(file);
  const { client, signed } = fakeClient(file, 4);
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  const error: unknown = await transferFile({
    file,
    declaration,
    id: "upload",
    client,
    concurrency: 2,
  }).catch((caught: unknown) => caught);
  expect(isStorageError(error, "STORAGE_UNAVAILABLE")).toBe(true);
  expect(error).toMatchObject({ retryable: true, details: { status: 503 } });
  expect(signed.length).toBeLessThanOrEqual(2);
  expect(client.complete).not.toHaveBeenCalled();
});

test("a failed transfer ignores late signatures and late PUT completions", async () => {
  const file = new File(["abc"], "parts.bin");
  const declaration = await describeFile(file);
  const { client, stored } = fakeClient(file, 1);
  const release = Promise.withResolvers<void>();
  const uploading = Promise.withResolvers<void>();
  const sign = client.signPart.bind(client);
  client.signPart = async (part) => {
    if (part.number === 3) await release.promise;
    return sign(part);
  };
  stubStorage(stored, async (number) => {
    if (number === 1) {
      await uploading.promise;
      throw new Error("disconnected");
    }
    uploading.resolve();
    await release.promise;
  });
  const progress: number[] = [];
  await expect(
    transferFile({
      file,
      declaration,
      id: "upload",
      client,
      concurrency: 3,
      onProgress: ({ completedParts }) => progress.push(completedParts),
    }),
  ).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
  release.resolve();
  // Let both pending lanes finish their already queued promise continuations.
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect([...stored.keys()]).toEqual([2]);
  expect(progress).toEqual([0]);
});

test("cancellation before or during hashing stops reads", async () => {
  const file = new File(["contents"], "sample.csv");
  const controller = new AbortController();
  const cancelled = vi.fn();
  let startReading!: () => void;
  const started = new Promise<void>((resolve) => {
    startReading = resolve;
  });
  const stream = vi.spyOn(file, "stream").mockImplementation(
    () =>
      new ReadableStream({
        pull() {
          startReading();
        },
        cancel: cancelled,
      }),
  );

  await expect(describeFile(file, { signal: AbortSignal.abort() })).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(stream).not.toHaveBeenCalled();
  const hashing = describeFile(file, { signal: controller.signal });
  await started;
  controller.abort();
  await expect(hashing).rejects.toMatchObject({ name: "AbortError" });
  expect(cancelled).toHaveBeenCalledOnce();
});
