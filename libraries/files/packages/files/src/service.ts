import {
  assertId,
  defaultRetryPolicy,
  isPermanentFailure,
  retryDelay,
  systemClock,
} from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type {
  AuthorizationDecision,
  CompletionResult,
  Declaration,
  FileAccess,
  FileIdentity,
  FileOperation,
  FileRecord,
  FilesClient,
  FilesOptions,
  FilesService,
  FilesStore,
  OwnedFileAccess,
  RejectionReason,
  SignedPart,
  StoredObject,
  UploadedPart,
  UploadProgress,
  UploadSession,
  VerificationResult,
} from "./contracts.ts";
import { FilesError, filesError, invalidId, invalidInput, isFilesError } from "./errors.ts";
import { digest } from "./hash.ts";

// S3 multipart upload limits.
const mib = 1024 ** 2;
const minPartSize = 5 * mib;
const maxPartSize = 5 * 1024 * mib;
const maxObjectSize = 5 * 1024 ** 4;
const maxParts = 10_000;

const minUploadLifetimeMs = 1000;
const maxSignedPartSeconds = 300;
const cleanupLeaseMs = 5 * 60 * 1000;
const cleanupRetryMs = 60 * 1000;
const defaultVerificationLeaseMs = 5 * 60 * 1000;
const tombstoneLifetimeMs = 7 * 24 * 60 * 60 * 1000;

const prefixPattern = /^[a-zA-Z0-9_/-]{1,128}$/u;
const requestKeyPattern = /^[a-zA-Z0-9_-]{1,128}$/u;
const sha256Pattern = /^[a-f0-9]{64}$/u;

/** Denial reasons are short codes, as Imports requires of them. */
const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/u;

/**
 * The host's denial reason, kept only when it is a short code. Anything else (free text, an
 * object, a value that could carry personal data or a secret) is recorded as `null`, because
 * the cause's details reach server logs.
 */
function denialReason(decision: AuthorizationDecision): string | null {
  if (typeof decision !== "object" || decision === null) return null;
  const reason: unknown = decision.reason;
  return typeof reason === "string" && reasonPattern.test(reason) ? reason : null;
}

function partCount(file: FileRecord) {
  return Math.ceil(file.declaration.size / file.partSize);
}

/** The last part carries the remainder; every other part fills the session's part size. */
function expectedPartSize(file: FileRecord, number: number) {
  const offset = (number - 1) * file.partSize;
  return Math.min(file.partSize, file.declaration.size - offset);
}

function isControlOrSurrogate(character: string) {
  const point = character.codePointAt(0) ?? 0;
  return point < 32 || point === 127 || (point >= 0xd800 && point <= 0xdfff);
}

/** File names are single path segments without control characters, so downloads stay safe. */
function fileNameRejection(name: unknown) {
  if (typeof name !== "string" || !name) return "empty";
  if (name.length > 255) return "too_long";
  if (name.includes("/") || name.includes("\\")) return "path_separator";
  for (const character of name) {
    if (isControlOrSurrogate(character)) return "control_character";
  }
  return null;
}

/** Rejects text PostgreSQL cannot store: NUL characters and lone surrogates. */
function isStorableText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= maxLength &&
    !value.includes("\0") &&
    value.isWellFormed()
  );
}

function assertOwner(owner: unknown): asserts owner is string {
  if (typeof owner !== "string" || !owner || !isStorableText(owner, 255)) {
    throw invalidInput("owner", "malformed");
  }
}

function assertDeclaration(declaration: Declaration) {
  if (!declaration || typeof declaration !== "object") {
    throw invalidInput("declaration", "not_object");
  }
  const nameRejection = fileNameRejection(declaration.name);
  if (nameRejection) throw invalidInput("declaration.name", nameRejection);
  if (!isStorableText(declaration.mediaType, 128)) {
    throw invalidInput("declaration.mediaType", "malformed");
  }
  const { size } = declaration;
  if (!Number.isSafeInteger(size) || size < 1 || size > maxObjectSize) {
    throw invalidInput("declaration.size", "out_of_range");
  }
  assertSha256(declaration.sha256, "declaration.sha256");
}

function assertSha256(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !sha256Pattern.test(value)) {
    throw invalidInput(path, "not_sha256");
  }
}

function assertAdmission(admission: { partSize: number; uploadLifetimeMs: number }, size: number) {
  const { partSize, uploadLifetimeMs } = admission;
  if (
    !Number.isSafeInteger(partSize) ||
    partSize < minPartSize ||
    partSize > maxPartSize ||
    Math.ceil(size / partSize) > maxParts
  ) {
    throw invalidInput("policy.admit.partSize", "out_of_range");
  }
  if (!Number.isSafeInteger(uploadLifetimeMs) || uploadLifetimeMs < minUploadLifetimeMs) {
    throw invalidInput("policy.admit.uploadLifetimeMs", "out_of_range");
  }
}

function toEpoch(value: Date | string, path: string) {
  const time = typeof value === "string" ? Date.parse(value) : value?.getTime?.();
  if (typeof time !== "number" || !Number.isFinite(time)) throw invalidInput(path, "not_a_time");
  return time;
}

function sameDeclaration(a: Declaration, b: Declaration) {
  return (
    a.name === b.name && a.mediaType === b.mediaType && a.size === b.size && a.sha256 === b.sha256
  );
}

function sameIdentity(a: FileIdentity, b: FileIdentity) {
  return a.id === b.id && a.etag === b.etag && a.size === b.size && a.sha256 === b.sha256;
}

function isUploadState(file: FileRecord) {
  return file.state === "starting" || file.state === "uploading" || file.state === "completing";
}

function isVerificationState(file: FileRecord) {
  return file.state === "uploaded" || file.state === "verifying";
}

function isRemovedState(file: FileRecord) {
  return file.state === "deleting" || file.state === "deleted";
}

/**
 * Creates the Files service. Each tenant's operations run through `forTenant`; verification
 * and cleanup are tenant-wide workers.
 *
 * @example
 * ```ts
 * const files = createFiles({ store, storage, policy, authorize });
 * const session = await files.forTenant(tenantId).start({ actorId, requestKey, declaration });
 * ```
 */
export function createFiles(options: FilesOptions): FilesService {
  const { storage, policy } = options;
  const root = options.store;
  const clock = options.clock ?? systemClock;
  const retry = options.retry ?? defaultRetryPolicy;
  const prefix = options.prefix ?? "files";
  if (typeof prefix !== "string" || !prefixPattern.test(prefix)) {
    throw invalidInput("prefix", "malformed");
  }
  if (!Number.isSafeInteger(policy.unclaimedLifetimeMs) || policy.unclaimedLifetimeMs < 1) {
    throw invalidInput("policy.unclaimedLifetimeMs", "out_of_range");
  }
  const verificationLeaseMs = options.verificationLeaseMs ?? defaultVerificationLeaseMs;
  if (!Number.isSafeInteger(verificationLeaseMs) || verificationLeaseMs < 1000) {
    throw invalidInput("verificationLeaseMs", "out_of_range");
  }
  const now = () => clock.now().getTime();

  /** Saves the changes at the next revision, or returns null if another writer got there first. */
  async function transition(store: FilesStore, file: FileRecord, changes: Partial<FileRecord>) {
    const next = { ...file, ...changes, revision: file.revision + 1 };
    return (await store.replace(file, next)) ? next : null;
  }

  /** Deletes the stored object and scrubs the record into a tombstone. False if the record moved on. */
  async function purge(store: FilesStore, file: FileRecord) {
    if (file.uploadId) await storage.abort(file.objectKey, file.uploadId);

    const object = await storage.stat(file.objectKey);
    if (object) {
      const recorded = file.identity?.etag ?? file.uploaded?.etag;
      const replaced = object.uploadMarker !== file.id || (recorded && object.etag !== recorded);
      if (replaced) throw filesError("SOURCE_CHANGED");
      await storage.remove(file.objectKey, object);
    }

    const tombstone = await transition(store, file, {
      state: "deleted",
      expiresAt: now() + tombstoneLifetimeMs,
      declaration: { name: "", mediaType: "", size: 0, sha256: "" },
      uploadId: null,
      uploaded: null,
      verifyAfter: null,
      identity: null,
    });
    return Boolean(tombstone);
  }

  /** Extends the cleanup lease briefly so the next sweep retries soon. */
  async function scheduleCleanupRetry(file: FileRecord) {
    await transition(root, file, { expiresAt: now() + cleanupRetryMs });
  }

  /** Hands a rejected file to cleanup; false if another writer moved it on. */
  async function reject(file: FileRecord, rejection: RejectionReason) {
    return transition(root, file, {
      state: "deleting",
      expiresAt: now(),
      verifyAfter: null,
      rejection,
    });
  }

  async function verifyNext(): Promise<VerificationResult> {
    const leasedAt = now();
    const reserved = await root.reserveUploaded(leasedAt, leasedAt + verificationLeaseMs);
    if (!reserved) return { status: "idle" };
    const target = { tenantId: reserved.scope.tenantId, id: reserved.id };
    const lost = { status: "lease_lost", ...target } as const;

    // A lease that expired under a stalled or crashed worker is taken again and counted as an
    // attempt. Cap retakes like retries, so a file no worker can finish is not leased forever.
    if (reserved.attempts > retry.maxAttempts) {
      return (await reject(reserved, "unverifiable"))
        ? { status: "rejected", ...target, reason: "unverifiable" }
        : lost;
    }

    const lease = { file: reserved, renewedAt: leasedAt };
    // The renewal in progress. A policy may read several opened streams at once; they share one
    // renewal, because two `replace` calls at the same revision would make the worker fence
    // itself out of its own lease.
    let renewal: Promise<void> | null = null;
    /**
     * Extends the lease once a third of it has passed. Called before each read of the object, so
     * a worker that keeps hashing keeps its file and one that stalls loses it. The renewal is
     * fenced by the record's revision: if anything else moved the file, it throws `LeaseLost`.
     */
    function renew(): Promise<void> {
      if (renewal) return renewal;
      const at = now();
      if (at - lease.renewedAt < verificationLeaseMs / 3) return Promise.resolve();
      renewal = extend(at).finally(() => {
        renewal = null;
      });
      return renewal;
    }
    async function extend(at: number) {
      const until = at + verificationLeaseMs;
      const renewed = await transition(root, lease.file, {
        verifyAfter: until,
        // Match the takeover window granted on first acquisition.
        expiresAt: Math.max(lease.file.expiresAt, until + verificationLeaseMs),
      });
      if (!renewed) throw new LeaseLost();
      lease.file = renewed;
      lease.renewedAt = at;
    }

    let outcome: FileIdentity | RejectionReason;
    try {
      // A stream the policy left unread may still be renewing: let it land, so the transitions
      // below fence on the latest revision.
      outcome = await inspect(lease.file, renew).finally(() => renewal?.catch(() => undefined));
    } catch (error) {
      if (error instanceof LeaseLost) return lost;
      if (isPermanentFailure(error)) {
        outcome = "policy_rejected";
      } else {
        const delayMs = retryDelay(retry, lease.file.attempts);
        if (delayMs === null) {
          const failed = await reject(lease.file, "unverifiable");
          return failed ? { status: "failed", ...target } : lost;
        }
        const verifyAfter = now() + delayMs;
        const retried = await transition(root, lease.file, {
          state: "uploaded",
          verifyAfter,
          expiresAt: Math.max(lease.file.expiresAt, verifyAfter + verificationLeaseMs),
        });
        return retried ? { status: "retry", ...target, delayMs } : lost;
      }
    }

    if (typeof outcome === "string") {
      const rejected = await reject(lease.file, outcome);
      return rejected ? { status: "rejected", ...target, reason: outcome } : lost;
    }
    const ready = await transition(root, lease.file, {
      state: "ready",
      identity: outcome,
      verifyAfter: null,
      expiresAt: now() + policy.unclaimedLifetimeMs,
    });
    return ready ? { status: "verified", ...target } : lost;
  }

  /**
   * Hashes the stored object and applies the policy. Runs only in the verification worker;
   * `renew` runs before each read of the object.
   */
  async function inspect(
    file: FileRecord,
    renew: () => Promise<void>,
  ): Promise<FileIdentity | RejectionReason> {
    const object = await storage.stat(file.objectKey);
    if (
      !object ||
      object.uploadMarker !== file.id ||
      (file.uploaded && object.etag !== file.uploaded.etag)
    ) {
      return "source_changed";
    }
    if (object.size !== file.declaration.size) return "size_mismatch";

    const open = async () => renewing(await storage.open(file.objectKey, object), renew);
    let content: { sha256: string; size: number };
    try {
      content = await digest(await open());
    } catch (error) {
      if (isFilesError(error, "SOURCE_CHANGED")) return "source_changed";
      throw error;
    }
    if (content.size !== object.size || content.sha256 !== file.declaration.sha256) {
      return "digest_mismatch";
    }

    const verified = { id: file.id, etag: object.etag, ...content };
    if (policy.verify) {
      const accepted = await policy.verify({
        tenantId: file.scope.tenantId,
        actorId: file.scope.actorId,
        declared: file.declaration,
        verified,
        open,
      });
      if (!accepted) return "policy_rejected";
    }
    return verified;
  }

  async function sweep(input: { limit?: number } = {}) {
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
      throw invalidInput("limit", "out_of_range");
    }

    const cutoff = now();
    const failed: string[] = [];
    let deleted = 0;
    for (let reserved = 0; reserved < limit; reserved++) {
      const deleting = await root.reserveExpired(cutoff, now() + cleanupLeaseMs);
      if (!deleting) break;
      try {
        if (await purge(root, deleting)) deleted++;
      } catch {
        await scheduleCleanupRetry(deleting);
        failed.push(deleting.id);
      }
    }
    await root.pruneDeleted(cutoff, limit);
    return { deleted, failed };
  }

  function client(tenantId: string, store: FilesStore, tx?: SqlExecutor): FilesClient {
    /** Refusals read as NOT_FOUND so callers cannot probe for files they may not see. */
    async function authorize(input: {
      actorId: string;
      operation: FileOperation;
      id?: string;
      owner?: string;
    }) {
      assertId(input.actorId, "actorId", invalidId);
      if (input.id !== undefined) assertId(input.id, "id", invalidId);
      const decision = await options.authorize({
        tenantId,
        ...input,
        ...(tx === undefined ? {} : { tx }),
      });
      if (decision === true) return;
      const reason = denialReason(decision);
      throw filesError("NOT_FOUND", {
        cause: new FilesError("FORBIDDEN", "The authorize hook denied access.", {
          details: { operation: input.operation, reason },
        }),
      });
    }

    async function find(id: string) {
      const file = await store.find(tenantId, id);
      if (!file) throw filesError("NOT_FOUND");
      return file;
    }

    /** Loads an upload for the actor who started it. */
    async function findOwnUpload(input: FileAccess, operation: FileOperation) {
      await authorize({ actorId: input.actorId, id: input.id, operation });
      const file = await find(input.id);
      if (file.scope.actorId !== input.actorId) throw filesError("NOT_FOUND");
      return file;
    }

    function requireActive(file: FileRecord) {
      if (file.expiresAt <= now() || isRemovedState(file)) {
        if (file.rejection) {
          throw filesError("VERIFICATION_FAILED", { details: { reason: file.rejection } });
        }
        throw filesError("EXPIRED");
      }
    }

    /**
     * Returns where a completed upload stands, or null while parts may still be sent.
     * Unclaimed uploads expire; claimed ones stay replayable until released.
     */
    function completion(file: FileRecord): CompletionResult | null {
      if (file.state === "claimed" && file.identity) {
        return { status: "ready", identity: file.identity };
      }
      if (file.state === "ready" && file.identity) {
        requireActive(file);
        return { status: "ready", identity: file.identity };
      }
      if (isVerificationState(file)) {
        requireActive(file);
        return { status: "verifying" };
      }
      return null;
    }

    function uploadSession(file: FileRecord): UploadSession {
      const progress: UploadProgress = completion(file) ?? { status: "uploading" };
      return {
        id: file.id,
        partSize: file.partSize,
        partCount: partCount(file),
        expiresAt: new Date(file.expiresAt).toISOString(),
        ...progress,
      };
    }

    function sessionWithoutParts(file: FileRecord) {
      return { session: uploadSession(file), parts: [] };
    }

    async function initialize(file: FileRecord): Promise<FileRecord> {
      requireActive(file);
      if (file.state !== "starting") return file;

      const uploadId = await storage.create(file.objectKey, file.id);
      const started = await transition(store, file, { state: "uploading", uploadId });
      if (started) return started;

      // Another request initialized this file first, so discard our multipart upload.
      try {
        await storage.abort(file.objectKey, uploadId);
      } catch {
        // The bucket lifecycle also reclaims attempts whose IDs never reached PostgreSQL.
      }
      const existing = await find(file.id);
      requireActive(existing);
      return existing;
    }

    async function replay(file: FileRecord, declaration: Declaration) {
      if (isRemovedState(file)) requireActive(file);
      if (!sameDeclaration(file.declaration, declaration)) throw filesError("CONFLICT");
      if (completion(file)) return uploadSession(file);
      return uploadSession(await initialize(file));
    }

    function assertAllPartsUploaded(file: FileRecord, parts: readonly UploadedPart[]) {
      if (parts.length !== partCount(file)) throw filesError("INCOMPLETE");
      for (const [index, part] of parts.entries()) {
        if (part.number !== index + 1 || part.size !== expectedPartSize(file, part.number)) {
          throw filesError("INCOMPLETE");
        }
      }
    }

    /** Completes the multipart upload in storage. Never reads the object's bytes. */
    async function finishStorage(file: FileRecord): Promise<StoredObject> {
      const existing = await storage.stat(file.objectKey);
      if (existing) return existing;
      const uploadId = file.uploadId;
      if (!uploadId) throw filesError("INCOMPLETE");

      try {
        const parts = await storage.list(file.objectKey, uploadId);
        assertAllPartsUploaded(file, parts);
        await storage.complete({ key: file.objectKey, uploadId, parts });
      } catch (error) {
        // An overlapping completion may have finished the object already.
        const recovered = await storage.stat(file.objectKey);
        if (recovered) return recovered;
        throw error;
      }

      const finished = await storage.stat(file.objectKey);
      if (!finished) throw filesError("SOURCE_CHANGED");
      return finished;
    }

    /** Moves the file into "completing", unless it has already completed. */
    async function reserveCompletion(
      file: FileRecord,
    ): Promise<{ result: CompletionResult } | { file: FileRecord }> {
      for (;;) {
        const result = completion(file);
        if (result) return { result };
        requireActive(file);
        if (file.state === "completing") return { file };
        if (file.state !== "uploading") throw filesError("INCOMPLETE");

        const completing = await transition(store, file, { state: "completing" });
        if (completing) return { file: completing };
        file = await find(file.id);
      }
    }

    async function assemble(file: FileRecord): Promise<StoredObject> {
      let object: StoredObject;
      try {
        object = await finishStorage(file);
      } catch (error) {
        // Missing parts return the file to "uploading" so the client can resume.
        if (isFilesError(error, "INCOMPLETE")) {
          await transition(store, file, { state: "uploading" });
        }
        throw error;
      }
      if (object.uploadMarker !== file.id) throw filesError("SOURCE_CHANGED");
      // Storage reports the size, so a wrong size is refused without reading the bytes.
      if (object.size !== file.declaration.size) {
        await transition(store, file, {
          state: "deleting",
          expiresAt: now(),
          rejection: "size_mismatch",
        });
        throw filesError("VERIFICATION_FAILED", { details: { reason: "size_mismatch" } });
      }
      return object;
    }

    /** Records the completed object for the verification worker. */
    async function saveUploaded(file: FileRecord, object: StoredObject): Promise<CompletionResult> {
      for (;;) {
        const uploaded = await transition(store, file, {
          state: "uploaded",
          uploaded: { etag: object.etag, size: object.size },
          verifyAfter: now(),
          expiresAt: now() + policy.unclaimedLifetimeMs,
        });
        if (uploaded) return { status: "verifying" };

        file = await find(file.id);
        const existing = completion(file);
        if (existing) return existing;
        // An overlapping early completion may restore "uploading" after storage committed.
        // The completed object still belongs to this file. Deletion must win its reservation.
        if (file.state !== "uploading" && file.state !== "completing") {
          throw filesError("CONFLICT");
        }
        requireActive(file);
      }
    }

    async function complete(input: FileAccess): Promise<CompletionResult> {
      const reservation = await reserveCompletion(await findOwnUpload(input, "complete"));
      if ("result" in reservation) return reservation.result;

      const object = await assemble(reservation.file);
      return saveUploaded(reservation.file, object);
    }

    async function resumeAfterCompletion(input: FileAccess) {
      await complete(input);
      const file = await find(input.id);
      if (!completion(file)) throw filesError("EXPIRED");
      return sessionWithoutParts(file);
    }

    function requireTransaction() {
      // Claims must join the caller's transaction so ownership commits with the owning record.
      if (!store.bound) throw filesError("TRANSACTION_REQUIRED");
    }

    return {
      tenantId,

      inTransaction(transaction) {
        return client(tenantId, root.inTransaction(transaction), transaction);
      },

      async start(input) {
        await authorize({ actorId: input.actorId, operation: "start" });
        assertDeclaration(input.declaration);
        if (typeof input.requestKey !== "string" || !requestKeyPattern.test(input.requestKey)) {
          throw invalidInput("requestKey", "malformed");
        }

        const existing = await store.byRequest(tenantId, input.actorId, input.requestKey);
        if (existing) return replay(existing, input.declaration);

        const admission = await policy.admit({
          tenantId,
          actorId: input.actorId,
          declaration: input.declaration,
        });
        assertAdmission(admission, input.declaration.size);

        const id = crypto.randomUUID();
        const file = await store.reserve({
          id,
          scope: { tenantId, actorId: input.actorId },
          requestKey: input.requestKey,
          declaration: input.declaration,
          objectKey: `${prefix}/${id}`,
          partSize: admission.partSize,
          expiresAt: now() + admission.uploadLifetimeMs,
          revision: 0,
          state: "starting",
          uploadId: null,
          uploaded: null,
          verifyAfter: null,
          attempts: 0,
          rejection: null,
          identity: null,
          owner: null,
        });
        // A concurrent start with the same request key may have reserved first.
        return replay(file, input.declaration);
      },

      async resume(input) {
        const file = await findOwnUpload(input, "resume");
        assertSha256(input.sha256, "sha256");
        if (file.state === "deleted") requireActive(file);
        if (input.sha256 !== file.declaration.sha256) throw filesError("CONFLICT");
        if (completion(file)) return sessionWithoutParts(file);

        let active = await initialize(file);
        if (active.state === "completing") {
          try {
            return await resumeAfterCompletion(input);
          } catch (error) {
            if (!isFilesError(error, "INCOMPLETE")) throw error;
            active = await find(input.id);
            requireActive(active);
          }
        }
        if (active.state !== "uploading" || !active.uploadId) {
          return sessionWithoutParts(active);
        }

        try {
          const parts = await storage.list(active.objectKey, active.uploadId);
          return { session: uploadSession(active), parts };
        } catch (error) {
          // A completion can consume the multipart ID before its object is recorded.
          if (!(await storage.stat(active.objectKey))) throw error;
          return resumeAfterCompletion(input);
        }
      },

      async signPart(input): Promise<SignedPart> {
        const file = await findOwnUpload(input, "signPart");
        requireActive(file);
        assertSha256(input.sha256, "sha256");
        if (input.sha256 !== file.declaration.sha256) throw filesError("CONFLICT");
        if (file.state !== "uploading" || !file.uploadId) throw filesError("CONFLICT");
        if (!Number.isInteger(input.number) || input.number < 1 || input.number > partCount(file)) {
          throw invalidInput("number", "out_of_range");
        }

        // A signed URL never outlives the upload session.
        const issuedAt = now();
        const secondsLeft = Math.floor((file.expiresAt - issuedAt) / 1000);
        const seconds = Math.min(maxSignedPartSeconds, secondsLeft);
        if (seconds < 1) throw filesError("EXPIRED");

        const signed = await storage.sign({
          key: file.objectKey,
          uploadId: file.uploadId,
          number: input.number,
          size: expectedPartSize(file, input.number),
          seconds,
          issuedAt: new Date(issuedAt),
        });
        return { ...signed, expiresAt: new Date(issuedAt + seconds * 1000).toISOString() };
      },

      complete,

      async abort(input) {
        let file = await findOwnUpload(input, "abort");
        for (;;) {
          if (file.state === "deleted") return { status: "aborted" };

          const claimedAt = now();
          const cleanupLeaseHeld = file.state === "deleting" && file.expiresAt > claimedAt;
          const abortable =
            file.state === "deleting" || isUploadState(file) || isVerificationState(file);
          if (cleanupLeaseHeld || !abortable) throw filesError("CONFLICT");

          // Object storage cannot roll back. A joined abort makes the file due for
          // sweep as soon as the host commits, without taking a cleanup lease.
          const deleting = await transition(store, file, {
            state: "deleting",
            expiresAt: store.bound ? claimedAt : claimedAt + cleanupLeaseMs,
            verifyAfter: null,
          });
          if (!deleting) {
            file = await find(input.id);
            continue;
          }
          if (store.bound) return { status: "aborted" };

          try {
            if (await purge(store, deleting)) return { status: "aborted" };
          } catch (error) {
            await scheduleCleanupRetry(deleting);
            throw error;
          }
          // Our lease expired and another cleanup took over; succeed only if it finished.
          const current = await store.find(tenantId, input.id);
          if (current?.state === "deleted") return { status: "aborted" };
          throw filesError("CONFLICT");
        }
      },

      async claim(input) {
        requireTransaction();
        await authorize({ ...pick(input), operation: "claim" });
        assertOwner(input.owner);

        for (;;) {
          const file = await find(input.id);
          if (file.scope.actorId !== input.actorId) throw filesError("NOT_FOUND");
          const alreadyClaimed = file.state === "claimed" && file.owner === input.owner;
          if (alreadyClaimed && file.identity) return file.identity;

          requireActive(file);
          if (isVerificationState(file))
            throw filesError("CONFLICT", { details: { status: "verifying" } });
          if (file.state !== "ready" || !file.identity) throw filesError("CONFLICT");
          if (await transition(store, file, { state: "claimed", owner: input.owner })) {
            return file.identity;
          }
        }
      },

      async release(input) {
        requireTransaction();
        await authorize({ ...pick(input), operation: "release" });
        const retainUntil = toEpoch(input.retainUntil, "retainUntil");

        for (;;) {
          const file = await find(input.id);
          if (file.state !== "claimed" || file.owner !== input.owner) {
            throw filesError("NOT_FOUND");
          }
          if (await transition(store, file, { state: "deleting", expiresAt: retainUntil })) {
            return { status: "released" };
          }
        }
      },

      async open(input) {
        await authorize({ ...pick(input), operation: "open" });
        const file = await find(input.id);
        const identity = file.identity;
        if (file.state !== "claimed" || file.owner !== input.owner || !identity) {
          throw filesError("NOT_FOUND");
        }
        if (input.expected && !sameIdentity(input.expected, identity)) {
          throw filesError("SOURCE_CHANGED");
        }

        const object = await storage.stat(file.objectKey);
        if (
          !object ||
          object.uploadMarker !== file.id ||
          object.etag !== identity.etag ||
          object.size !== identity.size
        ) {
          throw filesError("SOURCE_CHANGED");
        }

        return {
          body: await storage.open(file.objectKey, object),
          identity,
          name: file.declaration.name,
        };
      },
    };
  }

  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return client(tenantId, root);
    },
    verifyNext,
    sweep,
  };
}

/** Thrown inside verification when renewing the lease finds the file moved on. */
class LeaseLost extends Error {
  override readonly name = "LeaseLost";
}

/**
 * Wraps an object stream so `renew` runs before each read. It reads only on demand, so renewals
 * follow the consumer's progress. A failed renewal cancels the object stream and errors this one.
 */
function renewing(
  source: ReadableStream<Uint8Array>,
  renew: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          await renew();
        } catch (error) {
          await reader.cancel(error).catch(() => {});
          throw error;
        }
        const chunk = await reader.read();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}

/** The authorization fields of an owned-file request. */
function pick(input: OwnedFileAccess) {
  return { actorId: input.actorId, id: input.id, owner: input.owner };
}
