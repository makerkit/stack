import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";

/** What the browser declares before uploading: the bytes' name, type, size and SHA-256. */
export interface Declaration {
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
  /** Lowercase hex SHA-256 of the whole file. */
  readonly sha256: string;
}

/** The operations the `authorize` hook is asked about. */
export type FileOperation =
  | "start"
  | "resume"
  | "signPart"
  | "complete"
  | "abort"
  | "claim"
  | "release"
  | "open";

/** A part storage holds for a multipart upload. */
export interface UploadedPart {
  readonly number: number;
  readonly size: number;
  readonly etag: string;
}

/** A presigned part upload. Send the bytes with `PUT` and these headers before `expiresAt`. */
export interface SignedPart {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** ISO-8601 instant. */
  readonly expiresAt: string;
}

/** What storage reports about a completed object. */
export interface StoredObject {
  /** The file ID the object was uploaded for, read back from object metadata. */
  readonly uploadMarker: string;
  readonly etag: string;
  readonly size: number;
}

/** The verified bytes of a file. Store it with the host record and pass it back to `open`. */
export interface FileIdentity {
  readonly id: string;
  readonly etag: string;
  readonly size: number;
  readonly sha256: string;
}

/** Where an upload stands, as the uploading client sees it. */
export type UploadProgress =
  /** Parts may still be sent; `complete` assembles them. */
  | { readonly status: "uploading" }
  /** Storage holds the object and the verification worker has not accepted it yet. */
  | { readonly status: "verifying" }
  /** The bytes matched the declaration and the policy. The file can be claimed. */
  | { readonly status: "ready"; readonly identity: FileIdentity };

/** An upload session as returned by `start` and `resume`. */
export type UploadSession = {
  readonly id: string;
  readonly partSize: number;
  readonly partCount: number;
  /** ISO-8601 instant after which the session or the unclaimed file expires. */
  readonly expiresAt: string;
} & UploadProgress;

/** The result of `complete`: verification runs in the worker, never in the request. */
export type CompletionResult = Exclude<UploadProgress, { status: "uploading" }>;

/** Why the verification worker rejected an upload. */
export type RejectionReason =
  | "size_mismatch"
  | "digest_mismatch"
  | "policy_rejected"
  | "source_changed"
  | "unverifiable";

/** The lifecycle of a stored file record. */
export type FileState =
  | "starting"
  | "uploading"
  | "completing"
  /** Storage completed the object; waiting for the verification worker. */
  | "uploaded"
  /** Leased by a verification worker until `verifyAfter`. */
  | "verifying"
  | "ready"
  | "claimed"
  | "deleting"
  | "deleted";

/**
 * The persisted record of a file. Times are epoch milliseconds. Stores keep it whole and
 * compare `revision` on every write.
 */
export interface FileRecord {
  readonly id: string;
  readonly scope: { readonly tenantId: string; readonly actorId: string };
  readonly requestKey: string;
  readonly objectKey: string;
  readonly declaration: Declaration;
  readonly partSize: number;
  /** Upload deadline, unclaimed lifetime, cleanup lease or tombstone expiry, by state. */
  readonly expiresAt: number;
  readonly revision: number;
  readonly state: FileState;
  readonly uploadId: string | null;
  /** The completed object, recorded before verification. */
  readonly uploaded: { readonly etag: string; readonly size: number } | null;
  /** When the verification worker may next take the file, while uploaded or verifying. */
  readonly verifyAfter: number | null;
  /** Verification attempts started so far. */
  readonly attempts: number;
  readonly rejection: RejectionReason | null;
  readonly identity: FileIdentity | null;
  readonly owner: string | null;
}

/**
 * Persistence port of the service. `postgresFilesStore` from `@makerkit/files/postgres`
 * implements it. Every write compares the stored `revision` and reports whether it won.
 */
export interface FilesStore {
  /** Whether the store is bound to a host transaction. */
  readonly bound: boolean;
  /** The executor this store runs on: the root executor, or a transaction after `inTransaction`. */
  readonly executor: SqlExecutor;
  inTransaction(tx: SqlExecutor): FilesStore;
  byRequest(tenantId: string, actorId: string, requestKey: string): Promise<FileRecord | null>;
  /** Inserts the candidate, or returns the record already holding its request key. */
  reserve(candidate: FileRecord): Promise<FileRecord>;
  find(tenantId: string, id: string): Promise<FileRecord | null>;
  /** Writes `next` if the stored revision is still `previous.revision`. */
  replace(previous: FileRecord, next: FileRecord): Promise<boolean>;
  /** Moves one due file into deleting state, leased until `leaseUntil`, and returns it. */
  reserveExpired(now: number, leaseUntil: number): Promise<FileRecord | null>;
  /**
   * Moves one live uploaded file whose `verifyAfter` has passed into verifying state, leased
   * until `leaseUntil`, counts the attempt and returns it. Keep `expiresAt` at least
   * one lease interval past that deadline to allow takeover after a worker stalls.
   */
  reserveUploaded(now: number, leaseUntil: number): Promise<FileRecord | null>;
  /** Deletes up to `limit` tombstones that expired by `now`. */
  pruneDeleted(now: number, limit: number): Promise<void>;
}

/**
 * Object storage with S3 multipart semantics. `r2MultipartStorage` from `@makerkit/files/r2`
 * implements it. Throw `StorageError` for storage failures.
 */
export interface MultipartStorage {
  create(key: string, marker: string): Promise<string>;
  list(key: string, uploadId: string): Promise<UploadedPart[]>;
  sign(input: {
    key: string;
    uploadId: string;
    number: number;
    size: number;
    seconds: number;
    /** The service clock's time; the URL is valid from it for `seconds`. */
    issuedAt: Date;
  }): Promise<{ url: string; headers: Record<string, string> }>;
  complete(input: { key: string; uploadId: string; parts: readonly UploadedPart[] }): Promise<void>;
  abort(key: string, uploadId: string): Promise<void>;
  stat(key: string): Promise<StoredObject | null>;
  /** Streams the object, refusing with `SOURCE_CHANGED` if it is no longer `object`. */
  open(key: string, object: StoredObject): Promise<ReadableStream<Uint8Array>>;
  remove(key: string, object: StoredObject): Promise<void>;
}

/** The host's rules for admitting and accepting uploads. */
export interface UploadPolicy {
  admit(input: {
    tenantId: string;
    actorId: string;
    declaration: Declaration;
  }): Promise<{ partSize: number; uploadLifetimeMs: number }>;
  /**
   * Extra checks of verified bytes, run by the verification worker. Return `false` or throw
   * `PermanentFailure` to reject the file; any other error is retried.
   */
  verify?(input: {
    tenantId: string;
    actorId: string;
    declared: Declaration;
    verified: FileIdentity;
    open: () => Promise<ReadableStream<Uint8Array>>;
  }): Promise<boolean>;
  /** How long a verified file waits for a claim before cleanup removes it. */
  unclaimedLifetimeMs: number;
}

/** What the `authorize` hook is asked. */
export interface FileAuthorization {
  readonly tenantId: string;
  readonly actorId: string;
  readonly operation: FileOperation;
  readonly id?: string;
  readonly owner?: string;
  /** The host transaction when the client was bound with `inTransaction`. */
  readonly tx?: SqlExecutor;
}

/**
 * The hook's answer. Return `{ allowed: false, reason }` to record why access was denied: the
 * caller still sees `NOT_FOUND`, whose `cause` is a `FORBIDDEN` error with `details.reason`
 * for server logs. `toJSON()` never serializes the cause. A `reason` matching
 * `^[a-z][a-z0-9_]{0,63}$` is kept; any other reason is recorded as `null`.
 */
export type AuthorizationDecision = boolean | { readonly allowed: false; readonly reason: string };

/** Options for `createFiles`. */
export interface FilesOptions {
  readonly store: FilesStore;
  readonly storage: MultipartStorage;
  readonly policy: UploadPolicy;
  authorize(input: FileAuthorization): Promise<AuthorizationDecision>;
  /** Object key prefix. Defaults to `files`. */
  readonly prefix?: string;
  /**
   * Defaults to the system clock, not the database clock: storage checks presigned URLs
   * against wall time. Storage signs URLs at this clock's time.
   */
  readonly clock?: Clock;
  /**
   * Retries of failed verification reads. Defaults to `defaultRetryPolicy`. Its `maxAttempts`
   * also caps how often an expired verification lease is taken again.
   */
  readonly retry?: RetryPolicy;
  /**
   * How long a verification worker holds a file without reading it, in milliseconds. The worker
   * renews the lease while it reads the object, so only a stalled worker loses it. Defaults to
   * five minutes.
   */
  readonly verificationLeaseMs?: number;
}

/** Who is acting on a file of the client's tenant. */
export interface FileAccess {
  readonly actorId: string;
  readonly id: string;
}

/** A file attached to a host record. */
export interface OwnedFileAccess extends FileAccess {
  /** The host record that owns the file, such as `invoice:42`. */
  readonly owner: string;
}

/** The tenant-scoped operations of the Files service. */
export interface FilesClient {
  readonly tenantId: string;
  /** The same client bound to a host transaction; `authorize` receives it as `tx`. */
  inTransaction(tx: SqlExecutor): FilesClient;
  /** Starts an upload, or replays the one already started with the same request key. */
  start(input: {
    actorId: string;
    requestKey: string;
    declaration: Declaration;
  }): Promise<UploadSession>;
  /** Returns the session and the parts storage already holds, for the same bytes only. */
  resume(input: FileAccess & { sha256: string }): Promise<{
    session: UploadSession;
    parts: UploadedPart[];
  }>;
  signPart(input: FileAccess & { number: number; sha256: string }): Promise<SignedPart>;
  /**
   * Assembles the uploaded parts without reading them back. Returns `verifying` until the
   * verification worker accepts the bytes, then `ready` with their identity.
   */
  complete(input: FileAccess): Promise<CompletionResult>;
  /** A transaction-bound abort leaves storage deletion to the first sweep after commit. */
  abort(input: FileAccess): Promise<{ status: "aborted" }>;
  /** Attaches a ready file to a host record. Requires `inTransaction(tx)`. */
  claim(input: OwnedFileAccess): Promise<FileIdentity>;
  /** Detaches a claimed file; cleanup deletes it after `retainUntil`. Requires `inTransaction(tx)`. */
  release(input: OwnedFileAccess & { retainUntil: Date | string }): Promise<{ status: "released" }>;
  /** Streams a claimed file after checking the stored object is still the verified one. */
  open(input: OwnedFileAccess & { expected?: FileIdentity }): Promise<{
    body: ReadableStream<Uint8Array>;
    identity: FileIdentity;
    name: string;
  }>;
}

/** The outcome of one verification attempt. */
export type VerificationResult =
  /** No uploaded file is due. */
  | { readonly status: "idle" }
  | { readonly status: "verified"; readonly tenantId: string; readonly id: string }
  | {
      readonly status: "rejected";
      readonly tenantId: string;
      readonly id: string;
      readonly reason: RejectionReason;
    }
  /** Reading the object failed; the worker takes it again after `delayMs`. */
  | {
      readonly status: "retry";
      readonly tenantId: string;
      readonly id: string;
      readonly delayMs: number;
    }
  /** Reading failed on the last allowed attempt; the file is scheduled for deletion. */
  | { readonly status: "failed"; readonly tenantId: string; readonly id: string }
  /** Cleanup or another worker took the file while this attempt ran. */
  | { readonly status: "lease_lost"; readonly tenantId: string; readonly id: string };

/** The result of a cleanup pass. */
export interface SweepResult {
  readonly deleted: number;
  /** IDs whose storage deletion failed; they are retried a minute later. */
  readonly failed: string[];
}

/** The Files service: tenant clients and the tenant-wide workers. */
export interface FilesService {
  forTenant(tenantId: string): FilesClient;
  /**
   * Verification worker: hashes one uploaded file outside any request and marks it ready or
   * rejected. Call it until it returns `idle`, on a schedule or after `complete` returns
   * `verifying`.
   */
  verifyNext(): Promise<VerificationResult>;
  /** Cleanup worker: deletes up to `limit` (1–1000, default 100) expired files. */
  sweep(input?: { limit?: number }): Promise<SweepResult>;
}
