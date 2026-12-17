import { readFile } from "node:fs/promises";
import { PermanentFailure } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { fakeClock } from "@makerkit/stack-kit/testing";
import type { FakeClock } from "@makerkit/stack-kit/testing";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { describeFile } from "../src/browser.ts";
import { FilesError, isFilesError, StorageError } from "../src/index.ts";
import type {
  AuthorizationDecision,
  FileAuthorization,
  FilesClient,
  UploadPolicy,
} from "../src/index.ts";
import { createTestFiles, memoryStorage } from "../src/testing.ts";
import type { MemoryStorage, TestFiles } from "../src/testing.ts";

const minute = 60 * 1000;
const bytes = new TextEncoder().encode("alpha");
const declaration = await describeFile(new File([bytes], "data.csv", { type: "text/csv" }));
const otherBytes = new TextEncoder().encode("bravo");

let clock: FakeClock;
let storage: MemoryStorage;
let files: TestFiles;
let client: FilesClient;
let decide: (input: FileAuthorization) => AuthorizationDecision;
let verifyPolicy: UploadPolicy["verify"];

beforeEach(async () => {
  clock = fakeClock();
  storage = memoryStorage();
  decide = () => true;
  verifyPolicy = undefined;
  files = await createTestFiles({
    clock,
    storage,
    retry: { maxAttempts: 2, initialDelayMs: minute, maxDelayMs: minute, multiplier: 1 },
    authorize: async (input) => decide(input),
    policy: {
      async admit() {
        return { partSize: 5 * 1024 ** 2, uploadLifetimeMs: 60 * minute };
      },
      verify: (input) => verifyPolicy?.(input) ?? Promise.resolve(true),
      unclaimedLifetimeMs: 30 * minute,
    },
  });
  client = files.service.forTenant("north");
});

afterEach(async () => {
  await files.close();
});

async function upload(content = bytes) {
  const { id } = await client.start({
    actorId: "alice",
    requestKey: crypto.randomUUID(),
    declaration,
  });
  const signed = await client.signPart({
    actorId: "alice",
    id,
    number: 1,
    sha256: declaration.sha256,
  });
  storage.put(signed.url, content);
  return { actorId: "alice", id };
}

/** Runs one host transaction on the test database. */
function transaction<T>(work: (tx: SqlExecutor) => Promise<T>) {
  return files.executor.transaction(work);
}

test("complete() never downloads the object: verification reads it in the worker", async () => {
  const access = await upload();
  expect(await client.complete(access)).toEqual({ status: "verifying" });
  expect(storage.bytesRead).toBe(0);
  expect(await client.complete(access)).toEqual({ status: "verifying" });
  expect(storage.bytesRead).toBe(0);

  expect(await files.service.verifyNext()).toEqual({
    status: "verified",
    tenantId: "north",
    id: access.id,
  });
  expect(storage.bytesRead).toBe(bytes.byteLength);
  const result = await client.complete(access);
  expect(result).toEqual({
    status: "ready",
    identity: { id: access.id, etag: expect.any(String), size: 5, sha256: declaration.sha256 },
  });
  expect(await files.service.verifyNext()).toEqual({ status: "idle" });
});

test("bytes that differ from the declaration are rejected by the worker and never claimable", async () => {
  const access = await upload(otherBytes);
  expect(await client.complete(access)).toEqual({ status: "verifying" });
  expect(await files.service.verifyNext()).toMatchObject({
    status: "rejected",
    reason: "digest_mismatch",
  });
  await expect(client.complete(access)).rejects.toMatchObject({
    code: "VERIFICATION_FAILED",
    details: { reason: "digest_mismatch" },
  });
  await expect(
    transaction((tx) => client.inTransaction(tx).claim({ ...access, owner: "record:1" })),
  ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
  expect(await files.service.sweep()).toEqual({ deleted: 1, failed: [] });
  expect(storage.objects.size).toBe(0);
});

test("parts of the wrong size are refused as INCOMPLETE without reading the object", async () => {
  const access = await upload(new TextEncoder().encode("alphabet"));
  await expect(client.complete(access)).rejects.toMatchObject({
    code: "INCOMPLETE",
  });
  expect(storage.bytesRead).toBe(0);
});

test("a failed read is retried with the policy's delay, then the file fails verification", async () => {
  const access = await upload();
  await client.complete(access);
  const open = vi
    .spyOn(storage, "open")
    .mockRejectedValue(new StorageError("STORAGE_UNAVAILABLE", "down", { retryable: true }));
  expect(await files.service.verifyNext()).toEqual({
    status: "retry",
    tenantId: "north",
    id: access.id,
    delayMs: minute,
  });
  expect(await files.service.verifyNext()).toEqual({ status: "idle" });
  clock.advance(minute);
  expect(await files.service.verifyNext()).toEqual({
    status: "failed",
    tenantId: "north",
    id: access.id,
  });
  expect(open).toHaveBeenCalledTimes(2);
  await expect(client.complete(access)).rejects.toMatchObject({
    code: "VERIFICATION_FAILED",
    details: { reason: "unverifiable" },
  });
});

test("the policy rejects with false or PermanentFailure", async () => {
  for (const verdict of [false, "permanent"] as const) {
    verifyPolicy = async () => {
      if (verdict === "permanent") throw new PermanentFailure("Malware found.");
      return verdict;
    };
    const access = await upload();
    await client.complete(access);
    expect(await files.service.verifyNext()).toMatchObject({
      status: "rejected",
      reason: "policy_rejected",
    });
  }
});

test("a verification lease taken just before expiry protects the file until its first renewal", async () => {
  const access = await upload();
  await client.complete(access);
  clock.advance(30 * minute - 1000);
  const opened = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const open = storage.open.bind(storage);
  vi.spyOn(storage, "open").mockImplementation(async (...args) => {
    opened.resolve();
    await resume.promise;
    return open(...args);
  });
  const verifying = files.service.verifyNext();
  await opened.promise;
  try {
    clock.advance(2000);
    expect(await files.service.sweep()).toEqual({ deleted: 0, failed: [] });
    expect(await client.complete(access)).toEqual({ status: "verifying" });
  } finally {
    resume.resolve();
  }
  expect(await verifying).toMatchObject({ status: "verified", id: access.id });
});

test("cleanup respects a live lease recorded before workers extended the expiry", async () => {
  const access = await upload();
  await client.complete(access);
  const file = await files.store.find("north", access.id);
  if (!file) throw new Error("Upload missing");
  const verifyAfter = file.expiresAt + minute;
  await files.store.replace(file, {
    ...file,
    revision: file.revision + 1,
    state: "verifying",
    verifyAfter,
  });
  clock.set(new Date(file.expiresAt));
  expect(await files.service.sweep()).toEqual({ deleted: 0, failed: [] });
  clock.set(new Date(verifyAfter));
  expect(await files.service.sweep()).toEqual({ deleted: 1, failed: [] });
});

test("the upgrade repair gives an old retry a pickup window exactly once", async () => {
  clock.set(new Date());
  const access = await upload();
  await client.complete(access);
  const file = await files.store.find("north", access.id);
  if (!file) throw new Error("Upload missing");
  const verifyAfter = file.expiresAt + minute;
  await files.store.replace(file, {
    ...file,
    revision: file.revision + 1,
    attempts: 1,
    verifyAfter,
  });
  clock.set(new Date(verifyAfter));
  expect(await files.service.verifyNext()).toEqual({ status: "idle" });
  const repair = await readFile(
    new URL("../../../docs/repair-retries.sql", import.meta.url),
    "utf8",
  );
  await files.executor.query(repair, []);
  await files.executor.query(repair, []);
  expect(await files.store.find("north", access.id)).toMatchObject({
    revision: file.revision + 2,
    expiresAt: verifyAfter + 5 * minute,
  });
  expect(await files.service.sweep()).toEqual({ deleted: 0, failed: [] });
  expect(await files.service.verifyNext()).toMatchObject({ status: "verified", id: access.id });
});

test("a late transient failure leaves time to pick up the scheduled retry", async () => {
  const access = await upload();
  await client.complete(access);
  clock.advance(30 * minute - 1000);
  verifyPolicy = async () => {
    clock.advance(4 * minute + 30_000);
    throw new Error("temporarily unavailable");
  };
  expect(await files.service.verifyNext()).toMatchObject({ status: "retry", delayMs: minute });
  verifyPolicy = undefined;
  // The retry is due. Pick it up just beyond the original takeover window.
  clock.advance(5 * minute + 45_000);
  expect(await files.service.sweep()).toEqual({ deleted: 0, failed: [] });
  expect(await files.service.verifyNext()).toMatchObject({ status: "verified", id: access.id });
});

test.each([false, true])(
  "a stalled verifier can be replaced near expiry (renewed: %s)",
  async (renew) => {
    const access = await upload();
    await client.complete(access);
    clock.advance(30 * minute - 1000);
    const stalled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    verifyPolicy = async ({ open }) => {
      if (renew) {
        clock.advance(2 * minute);
        await new Response(await open()).arrayBuffer();
      }
      stalled.resolve();
      await release.promise;
      return true;
    };
    const first = files.service.verifyNext();
    await stalled.promise;
    verifyPolicy = undefined;
    // Exercise the end of the takeover window, including a renewal beyond the first.
    clock.advance(10 * minute - 1000);
    const second = await files.service.verifyNext().finally(release.resolve);
    expect(second).toMatchObject({ status: "verified", id: access.id });
    expect(await first).toMatchObject({ status: "lease_lost" });
  },
);

test("cleanup's deletion reservation wins against verification still in flight", async () => {
  const access = await upload();
  await client.complete(access);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opened = Promise.withResolvers<void>();
  const open = storage.open.bind(storage);
  vi.spyOn(storage, "open").mockImplementation(async (...args) => {
    opened.resolve();
    await held;
    return open(...args);
  });
  const verifying = files.service.verifyNext();
  await opened.promise;
  clock.advance(31 * minute);
  expect(await files.service.sweep()).toEqual({ deleted: 1, failed: [] });
  release();
  expect(await verifying).toEqual({ status: "lease_lost", tenantId: "north", id: access.id });
  expect(storage.objects.size).toBe(0);
});

/**
 * Replaces `storage.open` with a stream of one-byte chunks that hands each read to the test.
 * The stream pulls only when read, so a chunk is requested only after the reader asked for it.
 */
function steppedOpen() {
  const pulls: Array<PromiseWithResolvers<void>> = [];
  let requested = Promise.withResolvers<void>();
  const cancelled = vi.fn();
  const opened = vi.spyOn(storage, "open").mockImplementation(async () => {
    let offset = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          const gate = Promise.withResolvers<void>();
          pulls.push(gate);
          requested.resolve();
          await gate.promise;
          if (offset < bytes.length) controller.enqueue(bytes.slice(offset, ++offset));
          else controller.close();
        },
        cancel: cancelled,
      },
      { highWaterMark: 0 },
    );
  });
  return {
    cancelled,
    opened,
    /** Waits for the next chunk request and returns the function that answers it. */
    async next() {
      await requested.promise;
      requested = Promise.withResolvers<void>();
      const gate = pulls.at(-1);
      if (!gate) throw new Error("no pending read");
      return () => gate.resolve();
    },
  };
}

test("verification renews its lease while hashing, so a slow file is never handed to a second worker", async () => {
  const access = await upload();
  await client.complete(access);
  const reads = steppedOpen();
  const verifying = files.service.verifyNext();

  // Each chunk takes four minutes, so the hash outlives the five-minute lease it started with.
  for (let chunk = 0; chunk <= bytes.length; chunk++) {
    const answer = await reads.next();
    clock.advance(4 * minute);
    expect(await files.service.verifyNext()).toEqual({ status: "idle" });
    answer();
  }

  expect(await verifying).toEqual({ status: "verified", tenantId: "north", id: access.id });
  expect(reads.opened).toHaveBeenCalledOnce();
  expect(await files.store.find("north", access.id)).toMatchObject({
    state: "ready",
    attempts: 1,
  });
});

test("verification stops with lease_lost when renewing its lease finds the file moved on", async () => {
  const access = await upload();
  await client.complete(access);
  const reads = steppedOpen();
  const verifying = files.service.verifyNext();

  const answer = await reads.next();
  clock.advance(4 * minute);
  await client.abort(access);
  answer();

  expect(await verifying).toEqual({ status: "lease_lost", tenantId: "north", id: access.id });
  expect(reads.cancelled).toHaveBeenCalledOnce();
  expect(await files.store.find("north", access.id)).toMatchObject({ state: "deleted" });
});

test("concurrent reads of opened streams share one lease renewal instead of losing the lease", async () => {
  const access = await upload();
  await client.complete(access);
  // A policy that reads two streams at once, such as a sniffer and a scanner, renews the lease
  // from both before either renewal lands.
  verifyPolicy = async ({ open }) => {
    clock.advance(2 * minute); // past a third of the default five-minute lease
    const [a, b] = await Promise.all([open(), open()]);
    await Promise.all([new Response(a).arrayBuffer(), new Response(b).arrayBuffer()]);
    return true;
  };

  expect(await files.service.verifyNext()).toEqual({
    status: "verified",
    tenantId: "north",
    id: access.id,
  });
  expect(await files.store.find("north", access.id)).toMatchObject({
    state: "ready",
    attempts: 1,
  });
});

test("a file whose verification lease keeps expiring is rejected as unverifiable after maxAttempts", async () => {
  const short = await createTestFiles({
    clock,
    storage,
    retry: { maxAttempts: 2, initialDelayMs: minute, maxDelayMs: minute, multiplier: 1 },
    verificationLeaseMs: minute,
  });
  try {
    const shortClient = short.service.forTenant("north");
    const { id } = await shortClient.start({ actorId: "alice", requestKey: "slow", declaration });
    const signed = await shortClient.signPart({
      actorId: "alice",
      id,
      number: 1,
      sha256: declaration.sha256,
    });
    storage.put(signed.url, bytes);
    await shortClient.complete({ actorId: "alice", id });

    // Workers that stall before reading (a hung storage request) never renew their lease.
    const stalled = Promise.withResolvers<void>();
    const opened: Array<PromiseWithResolvers<void>> = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const open = storage.open.bind(storage);
    let calls = 0;
    vi.spyOn(storage, "open").mockImplementation(async (...args) => {
      opened[calls++]?.resolve();
      await stalled.promise;
      return open(...args);
    });
    const first = short.service.verifyNext();
    await opened[0]?.promise;
    clock.advance(minute + 1);
    const second = short.service.verifyNext();
    await opened[1]?.promise;
    clock.advance(minute + 1);

    expect(await short.service.verifyNext()).toEqual({
      status: "rejected",
      tenantId: "north",
      id,
      reason: "unverifiable",
    });
    expect(calls).toBe(2);
    stalled.resolve();
    expect(await first).toMatchObject({ status: "lease_lost" });
    expect(await second).toMatchObject({ status: "lease_lost" });
    await expect(shortClient.complete({ actorId: "alice", id })).rejects.toMatchObject({
      code: "VERIFICATION_FAILED",
      details: { reason: "unverifiable" },
    });
  } finally {
    await short.close();
  }
});

test("a root executor cannot stand in for a host transaction", () => {
  expect(() => client.inTransaction(files.executor)).toThrowError(
    expect.objectContaining({ code: "TRANSACTION_REQUIRED" }),
  );
});

test("a bound abort leaves bytes intact on rollback and hands committed deletion to sweep", async () => {
  const access = await upload();
  await client.complete(access);
  await files.service.verifyNext();
  const owned = { ...access, owner: "record:1" };
  await transaction((tx) => client.inTransaction(tx).claim(owned));

  async function detach(tx: SqlExecutor) {
    const bound = client.inTransaction(tx);
    await bound.release({ ...owned, retainUntil: clock.now() });
    expect(await bound.abort(access)).toEqual({ status: "aborted" });
  }
  await expect(
    transaction(async (tx) => {
      await detach(tx);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  expect(await new Response((await client.open(owned)).body).text()).toBe("alpha");
  await transaction(detach);
  expect(storage.objects.size).toBe(1);
  expect(await files.service.sweep()).toEqual({ deleted: 1, failed: [] });
  expect(storage.objects.size).toBe(0);
});

test("claim must join a host transaction and the file must be verified", async () => {
  const access = await upload();
  await client.complete(access);
  const owned = { ...access, owner: "record:1" };
  await expect(client.claim(owned)).rejects.toMatchObject({ code: "TRANSACTION_REQUIRED" });
  await expect(transaction((tx) => client.inTransaction(tx).claim(owned))).rejects.toMatchObject({
    code: "CONFLICT",
    details: { status: "verifying" },
  });

  await files.service.verifyNext();
  const identity = await transaction((tx) => client.inTransaction(tx).claim(owned));
  expect(identity.sha256).toBe(declaration.sha256);
  const opened = await client.open({ ...owned, expected: identity });
  expect(await new Response(opened.body).text()).toBe("alpha");
  expect(opened.name).toBe("data.csv");

  await expect(
    transaction(async (tx) => {
      await client.inTransaction(tx).release({ ...owned, retainUntil: "2026-01-01T02:00:00Z" });
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  await expect(client.open(owned)).resolves.toMatchObject({ identity });
  await transaction((tx) =>
    client.inTransaction(tx).release({ ...owned, retainUntil: new Date("2026-01-01T02:00:00Z") }),
  );
  await expect(client.open(owned)).rejects.toMatchObject({ code: "NOT_FOUND" });
  clock.set("2026-01-01T02:00:00Z");
  expect(await files.service.sweep()).toEqual({ deleted: 1, failed: [] });
});

test("a denial reads as NOT_FOUND and carries the hook's reason for server logs only", async () => {
  const access = await upload();
  decide = ({ operation }) =>
    operation === "resume" ? { allowed: false, reason: "suspended" } : true;
  const error: unknown = await client
    .resume({ ...access, sha256: declaration.sha256 })
    .catch((caught: unknown) => caught);
  expect(isFilesError(error, "NOT_FOUND")).toBe(true);
  const cause = (error as FilesError).cause;
  expect(cause).toBeInstanceOf(FilesError);
  expect(cause).toMatchObject({
    code: "FORBIDDEN",
    details: { operation: "resume", reason: "suspended" },
  });
  expect(JSON.stringify(error)).not.toContain("suspended");
});

test.each([
  ["free text with personal data", "alice@example.com is suspended"],
  ["an uppercase code", "SUSPENDED"],
  ["a code over 64 characters", `a${"b".repeat(64)}`],
  ["a non-string", { email: "alice@example.com" }],
])("a denial reason that is %s is recorded as null", async (_, reason) => {
  const access = await upload();
  decide = () => ({ allowed: false, reason }) as AuthorizationDecision;
  const error: unknown = await client
    .resume({ ...access, sha256: declaration.sha256 })
    .catch((caught: unknown) => caught);
  expect(isFilesError(error, "NOT_FOUND")).toBe(true);
  expect((error as FilesError).cause).toMatchObject({
    code: "FORBIDDEN",
    details: { operation: "resume", reason: null },
  });
});

test("other tenants and actors see NOT_FOUND", async () => {
  const access = await upload();
  await expect(files.service.forTenant("south").complete(access)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(client.complete({ ...access, actorId: "bob" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

test("runtime input is validated with stable paths", async () => {
  expect(() => files.service.forTenant("")).toThrow(
    expect.objectContaining({
      code: "INVALID_INPUT",
      details: { path: "tenantId", reason: "empty" },
    }),
  );
  await expect(
    client.start({
      actorId: "alice",
      requestKey: "k",
      declaration: { ...declaration, mediaType: "bad\0type" },
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT", details: { path: "declaration.mediaType" } });
  await expect(
    client.start({
      actorId: "alice",
      requestKey: "k",
      declaration: { ...declaration, name: "../x" },
    }),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "declaration.name", reason: "path_separator" },
  });
  await expect(files.service.sweep({ limit: 0 })).rejects.toMatchObject({
    details: { path: "limit" },
  });
});

test("sessions report ISO times and the upload status", async () => {
  const session = await client.start({ actorId: "alice", requestKey: "report", declaration });
  expect(session).toEqual({
    id: session.id,
    partSize: 5 * 1024 ** 2,
    partCount: 1,
    expiresAt: "2026-01-01T01:00:00.000Z",
    status: "uploading",
  });
  const sign = vi.spyOn(storage, "sign");
  const signed = await client.signPart({
    actorId: "alice",
    id: session.id,
    number: 1,
    sha256: declaration.sha256,
  });
  expect(signed.expiresAt).toBe("2026-01-01T00:05:00.000Z");
  // Storage signs at the service clock's time, so the URL and the reported expiry agree.
  expect(sign).toHaveBeenCalledWith(
    expect.objectContaining({ issuedAt: new Date("2026-01-01T00:00:00.000Z"), seconds: 300 }),
  );
});

test("StorageError is exported with stable codes", () => {
  const error = new StorageError("STORAGE_REJECTED", "denied", { details: { status: 403 } });
  expect(error.toJSON()).toMatchObject({ name: "StorageError", code: "STORAGE_REJECTED" });
});
