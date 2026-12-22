import { assertId, decodeCursor, encodeCursor } from "@makerkit/stack-kit";
import type { Clock, JsonObject, JsonValue } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { assertReadCommitted } from "@makerkit/stack-kit/sql";
import {
  ChangeHistoryError,
  idempotencyConflict,
  invalidInput,
  rethrowIsolation,
  transactionRequired,
} from "./errors.ts";

export type { ChangeHistoryErrorCode } from "./errors.ts";
export { ChangeHistoryError, isChangeHistoryError } from "./errors.ts";

// ---------------------------------------------------------------------------------------------
// Vocabulary

/** One record kind: the fields the library keeps history for, and which of them hold text. */
export type KindDefinition = {
  readonly fields: readonly [string, ...string[]];
  /** Fields whose values erasure removes and redaction may rewrite. A subset of `fields`. */
  readonly text?: readonly string[];
};
/** Record kinds by name. Pass them as a literal so kinds and fields are checked. */
export type KindDefinitions = { readonly [kind: string]: KindDefinition };
/** The kind names of `K`. */
export type KindName<K extends KindDefinitions> = keyof K & string;
/** The fields of kind `T` of `K`. */
export type FieldOf<
  K extends KindDefinitions,
  T extends KindName<K> = KindName<K>,
> = K[T]["fields"][number];
/** The text fields of kind `T` of `K`. */
export type TextFieldOf<
  K extends KindDefinitions,
  T extends KindName<K> = KindName<K>,
> = K[T]["text"] extends readonly string[] ? K[T]["text"][number] : never;

/** Who made a change: a person, an assistant, an API key. Both parts are ids, never names. */
export type Actor = { type: string; id: string };
/** A host record the library tracks. */
export type TargetRef<T extends string = string> = { kind: T; id: string };
/** A target at a version the caller read. Use 0 for a record that does not exist yet. */
export type ExpectedTarget<T extends string = string> = TargetRef<T> & { expectedVersion: number };
/** A target pinned at a version. */
export type VersionedTarget<T extends string = string> = TargetRef<T> & { version: number };

/** The library's row for a target: its current version and who changed it last. */
export type Head<T extends string = string> = TargetRef<T> & {
  version: number;
  state: "live" | "erased";
  changedBy: Actor;
  /** ISO 8601 UTC. */
  changedAt: string;
};
/** One feed entry. Holds field names, never values. */
export type Change<T extends string = string> = TargetRef<T> & {
  version: number;
  operation: string;
  fields: string[];
  actor: Actor;
  /** ISO 8601 UTC. */
  createdAt: string;
  /** The prepared change that made it, if any. */
  preparedId: string | null;
};
/** The values a change wrote, the only place the library keeps record text. */
export type Revision = {
  version: number;
  operation: string;
  /** The changed fields. A value erasure or redaction removed reads `null`. */
  values: JsonObject;
  /** Fields whose values were removed by erasure or a later redaction. */
  removed: string[];
  actor: Actor;
  reason: string | null;
  /** ISO 8601 UTC. */
  createdAt: string;
};

export type Page<T> = { items: T[]; nextCursor: string | null };
/**
 * A feed page. A feed never ends, so `nextCursor` is always set: store it and poll again.
 * `more` says whether another page is ready now.
 */
export type FeedPage<T extends string = string> = {
  items: Change<T>[];
  nextCursor: string;
  more: boolean;
};

// ---------------------------------------------------------------------------------------------
// Results

/** Another writer moved the record; `head` is its state now, or `null` if it has none. */
export type Stale<T extends string = string> = { status: "stale"; head: Head<T> | null };
/** The record was erased; it accepts no further changes. */
export type Erased<T extends string = string> = { status: "erased"; head: Head<T> };
/** The target is missing or the actor may not see it; the two are not told apart. */
export type Unavailable = { status: "unavailable" };

export type RecordResult<T extends string = string> =
  | { status: "recorded"; change: Change<T>; result: JsonObject }
  /** The key was used before for the same request; `result` holds the refs it returned. */
  | { status: "replayed"; result: JsonObject }
  | Stale<T>
  | Erased<T>
  | Unavailable;
export type RedactResult<T extends string = string> =
  | { status: "redacted"; change: Change<T>; result: JsonObject }
  | Stale<T>
  | Erased<T>
  | Unavailable;
export type EraseResult<T extends string = string> =
  | { status: "erased"; head: Head<T> }
  | { status: "already_erased"; head: Head<T> }
  | Unavailable;
export type AdoptResult<T extends string = string> =
  | { status: "adopted" | "exists"; head: Head<T> }
  | Unavailable;

/** A saved point in the feed plus the target versions it cited. */
export type Snapshot<T extends string = string> = {
  id: string;
  label: string;
  pins: VersionedTarget<T>[];
  createdBy: Actor;
  /** ISO 8601 UTC. */
  createdAt: string;
};
export type SaveSnapshotResult<T extends string = string> =
  | { status: "saved"; snapshot: Snapshot<T> }
  | { status: "label_taken" }
  | Unavailable;
/** A snapshot begun before the host read the records it will cite. */
export interface SnapshotDraft<T extends string = string> {
  save(input: {
    actor: Actor;
    label: string;
    pin: readonly VersionedTarget<T>[];
  }): Promise<SaveSnapshotResult<T>>;
}
export type PinStatus = "unchanged" | "changed" | "erased" | "missing";
export type SnapshotCheck<T extends string = string> = {
  snapshot: Snapshot<T>;
  items: (VersionedTarget<T> & { status: PinStatus; head: Head<T> | null })[];
};

export type PreparedStatus = "pending" | "confirmed" | "cancelled" | "refused" | "expired";
/** A single-use action waiting for a person to confirm it. */
export type PreparedChange<T extends string = string> = {
  id: string;
  action: string;
  targets: VersionedTarget<T>[];
  params: JsonObject;
  /** The text shown to the person confirming; `null` once erasure removed it. */
  summary: string | null;
  status: PreparedStatus;
  refusal: "expired" | "stale" | null;
  result: JsonObject | null;
  createdBy: Actor;
  /** ISO 8601 UTC. */
  createdAt: string;
  /** ISO 8601 UTC. */
  expiresAt: string;
  decidedBy: Actor | null;
  decidedAt: string | null;
};
export type PrepareResult<T extends string = string> =
  | { status: "prepared" | "replayed"; prepared: PreparedChange<T> }
  | (Stale<T> & { target: TargetRef<T> })
  | (Erased<T> & { target: TargetRef<T> })
  | Unavailable;
export type ConfirmResult<T extends string = string> =
  | { status: "confirmed"; result: JsonObject }
  | { status: "already_confirmed"; result: JsonObject }
  | { status: "cancelled" }
  /** Refused earlier, finally: prepare a new action against the current versions. */
  | { status: "refused"; reason: "expired" | "stale" }
  | { status: "expired" }
  | (Stale<T> & { target: TargetRef<T> })
  | Unavailable;
export type CancelResult<T extends string = string> =
  | { status: "cancelled" }
  | { status: "not_pending"; prepared: PreparedChange<T> }
  | Unavailable;

/** What `confirm` hands the host's effect. */
export type ConfirmScope<K extends KindDefinitions> = {
  /** The executor of the confirmation's savepoint. Write the host's rows through it. */
  tx: SqlExecutor;
  /** The same client, bound to `tx`. Every change it records carries the prepared id. */
  history: ChangeHistoryClient<K>;
  prepared: PreparedChange<KindName<K>>;
};

// ---------------------------------------------------------------------------------------------
// Authorization

export type ChangeHistoryOperation =
  | "record"
  | "adopt"
  | "read"
  | "feed"
  | "snapshot"
  | "prepare"
  | "confirm"
  | "cancel"
  | "erase"
  | "redact"
  | "acknowledge";
/** What the host's authorization hook receives. */
export type ChangeHistoryAuthorization<K extends KindDefinitions = KindDefinitions> = {
  actor: { tenantId: string } & Actor;
  operation: ChangeHistoryOperation;
  /** The record, or `null` for tenant-wide operations: `feed`, `snapshot`, `acknowledge`. */
  target: TargetRef<KindName<K>> | null;
  /** The operation's transaction, for permission reads. */
  tx: SqlExecutor;
};
/** `true` allows. `false` or `{ reason }` denies; the reason is for the host's logs. */
export type AuthorizationVerdict = boolean | { reason: string };

// ---------------------------------------------------------------------------------------------
// Store port

/** A position in the feed: the writing transaction's id and the row id, both as text. */
export type FeedPosition = { xid: string; id: string };
export type StoredHead = Head;
export type StoredChange = Change & { position: FeedPosition };
export type StoredRevision = Revision;
export type StoredSnapshot = Snapshot;
export type StoredPrepared = Omit<PreparedChange, "status"> & {
  status: "pending" | "confirmed" | "cancelled" | "refused";
  /** Whether `expiresAt` has passed by the clock the read used. */
  expired: boolean;
  summaryHash: string;
  requestHash: string;
  key: string;
};
export type NewChange = {
  tenantId: string;
  target: TargetRef;
  version: number;
  operation: string;
  values: JsonObject;
  actor: Actor;
  reason: string | null;
  /** ISO 8601 UTC, the head's `changedAt`. */
  createdAt: string;
  preparedId: string | null;
};
export type NewPrepared = {
  tenantId: string;
  id: string;
  key: string;
  action: string;
  targets: VersionedTarget[];
  params: JsonObject;
  summary: string;
  summaryHash: string;
  requestHash: string;
  actor: Actor;
  ttlMs: number;
  at: Date | null;
};
export type PreparedSettlement = {
  status: "confirmed" | "cancelled" | "refused";
  refusal: "expired" | "stale" | null;
  result: JsonObject | null;
  actor: Actor;
  at: Date | null;
};

/** Storage operations bound to one transaction. `postgresChangeHistoryStore` implements them. */
export interface ChangeHistoryStoreTransaction {
  readonly executor: SqlExecutor;
  /** Runs `work` in a savepoint: a throw rolls back everything it wrote. */
  savepoint<T>(work: (tx: ChangeHistoryStoreTransaction) => Promise<T>): Promise<T>;
  claimOperation(claim: {
    tenantId: string;
    operation: string;
    key: string;
    requestHash: string;
    target: TargetRef;
    at: Date | null;
  }): Promise<
    { status: "claimed" } | { status: "existing"; requestHash: string; result: JsonObject | null }
  >;
  completeOperation(
    tenantId: string,
    operation: string,
    key: string,
    result: JsonObject,
  ): Promise<void>;
  head(tenantId: string, target: TargetRef): Promise<StoredHead | null>;
  /** Heads in `(kind, id)` order, locked when `lock` is set. */
  heads(tenantId: string, targets: readonly TargetRef[], lock?: boolean): Promise<StoredHead[]>;
  /** Moves a live head from `expectedVersion` to the next version; `null` if it moved. */
  advanceHead(
    tenantId: string,
    target: TargetRef,
    expectedVersion: number,
    actor: Actor,
    at: Date | null,
    state?: "live" | "erased",
  ): Promise<StoredHead | null>;
  adoptHead(
    tenantId: string,
    target: TargetRef,
    version: number,
    actor: Actor,
    at: Date | null,
  ): Promise<boolean>;
  appendChange(change: NewChange): Promise<StoredChange>;
  history(
    tenantId: string,
    target: TargetRef,
    beforeVersion: number | null,
    limit: number,
  ): Promise<StoredRevision[]>;
  /** Nulls `fields` in the target's revisions, and their reasons when `clearReasons` is set. */
  removeValues(
    tenantId: string,
    target: TargetRef,
    fields: readonly string[],
    clearReasons: boolean,
  ): Promise<void>;
  forgetOperations(tenantId: string, target: TargetRef): Promise<void>;
  clearSummaries(tenantId: string, target: TargetRef): Promise<void>;
  /** The oldest transaction id still running; every row below it has committed or aborted. */
  watermark(): Promise<string>;
  feed(
    tenantId: string,
    query: {
      after: FeedPosition;
      watermark: string;
      kinds: readonly string[] | null;
      limit: number;
      snapshotId: string | null;
    },
  ): Promise<StoredChange[]>;
  heldSince(tenantId: string, watermark: string): Promise<string | null>;
  captureSnapshot(): Promise<{ snap: string; xid: string }>;
  saveSnapshot(input: {
    tenantId: string;
    id: string;
    label: string;
    snap: string;
    xid: string;
    pins: VersionedTarget[];
    actor: Actor;
    at: Date | null;
  }): Promise<boolean>;
  snapshot(tenantId: string, id: string): Promise<StoredSnapshot | null>;
  prepared(
    tenantId: string,
    id: string,
    now: Date | null,
    lock?: boolean,
  ): Promise<StoredPrepared | null>;
  preparedByKey(tenantId: string, key: string, now: Date | null): Promise<StoredPrepared | null>;
  insertPrepared(input: NewPrepared): Promise<boolean>;
  settlePrepared(tenantId: string, id: string, settlement: PreparedSettlement): Promise<void>;
  readerPosition(tenantId: string, readerId: string): Promise<FeedPosition | null>;
  setReaderPosition(
    tenantId: string,
    readerId: string,
    position: FeedPosition,
    at: Date | null,
  ): Promise<void>;
}

/** Change History storage; `postgresChangeHistoryStore` from `./postgres` implements it. */
export interface ChangeHistoryStore {
  transaction<T>(work: (tx: ChangeHistoryStoreTransaction) => Promise<T>): Promise<T>;
  inTransaction(tx: SqlExecutor): ChangeHistoryStoreTransaction;
  /** Deletes up to `limit` operation rows and finished prepared changes older than the cutoff. */
  sweep(options: { olderThan: Date; limit: number }): Promise<number>;
  /** Deletes up to `limit` rows of each table for the tenant. */
  eraseTenant(tenantId: string, limit: number): Promise<"done" | "retry">;
}

// ---------------------------------------------------------------------------------------------
// Service

export type ChangeHistoryOptions<K extends KindDefinitions> = {
  store: ChangeHistoryStore;
  kinds: K;
  /**
   * Keys the request hashes that detect a reused idempotency key. A request often holds the
   * submitted text, and a plain hash of short text can be guessed. At least 32 characters.
   */
  requestSecret: string;
  authorize(
    request: ChangeHistoryAuthorization<K>,
  ): AuthorizationVerdict | Promise<AuthorizationVerdict>;
  /** Stamps changes and decides expiry. Defaults to the database clock. */
  clock?: Clock;
  /** How long a replay key is kept. Defaults to 30 days. */
  operationRetentionMs?: number;
};

type RecordInput<K extends KindDefinitions, T extends KindName<K>> = {
  actor: Actor;
  /** The host's name for the write, such as `evidence_review`. */
  operation: string;
  /** Idempotency key, unique per operation within the tenant. */
  key: string;
  /** The request as the client sent it. Only its keyed hash is stored. */
  request: JsonValue;
  target: ExpectedTarget<T>;
  changes: { readonly [F in FieldOf<K, T>]?: JsonValue };
  /** Why, in the actor's words. Never quote record text: erasure cannot find it here. */
  reason?: string;
};
/** The host's write. Return refs only, never text: replays hand them back. */
export type ApplyChange = (tx: SqlExecutor) => Promise<JsonObject | void>;

/** Tenant-scoped Change History operations. */
export interface ChangeHistoryClient<K extends KindDefinitions = KindDefinitions> {
  /**
   * Checks the key, then the version, then runs the host's write and records the change, all
   * in one savepoint. Any status but `recorded` leaves no library rows behind.
   */
  record<T extends KindName<K>>(
    input: RecordInput<K, T>,
    apply?: ApplyChange,
  ): Promise<RecordResult<T>>;
  /** Gives a record that existed before adoption a head, without a revision. */
  adopt<T extends KindName<K>>(input: {
    actor: Actor;
    target: TargetRef<T>;
    version: number;
  }): Promise<AdoptResult<T>>;
  head<T extends KindName<K>>(input: {
    actor: Actor;
    target: TargetRef<T>;
  }): Promise<Head<T> | null>;
  /** Revisions, newest first. */
  history<T extends KindName<K>>(input: {
    actor: Actor;
    target: TargetRef<T>;
    cursor?: string | null;
    limit?: number;
  }): Promise<Page<Revision> | null>;
  /** Committed changes after the cursor, each exactly once, or those a snapshot did not see. */
  changesSince(input: {
    actor: Actor;
    cursor?: string | null;
    snapshot?: string;
    kinds?: readonly KindName<K>[];
    limit?: number;
  }): Promise<FeedPage<KindName<K>> | null>;
  /** When the oldest committed change that a running transaction holds back was written. */
  feedStatus(input: { actor: Actor }): Promise<{ heldSince: string | null } | null>;
  /** Captures what this transaction can see. Call it before reading the records to cite. */
  beginSnapshot(): Promise<SnapshotDraft<KindName<K>>>;
  checkSnapshot(input: { actor: Actor; id: string }): Promise<SnapshotCheck<KindName<K>> | null>;
  prepare<T extends KindName<K>>(input: {
    actor: Actor;
    action: string;
    key: string;
    request: JsonValue;
    targets: readonly ExpectedTarget<T>[];
    params?: JsonObject;
    summary: string;
    /** Defaults to and may not exceed 30 minutes. */
    ttlMs?: number;
  }): Promise<PrepareResult<T>>;
  getPrepared(input: { actor: Actor; id: string }): Promise<PreparedChange<KindName<K>> | null>;
  confirm(
    input: { actor: Actor; id: string },
    apply: (scope: ConfirmScope<K>) => Promise<JsonObject | void>,
  ): Promise<ConfirmResult<KindName<K>>>;
  cancel(input: { actor: Actor; id: string }): Promise<CancelResult<KindName<K>>>;
  /** Removes the target's text from every library row and leaves a tombstone. */
  erase<T extends KindName<K>>(input: {
    actor: Actor;
    target: TargetRef<T>;
    reason?: string;
  }): Promise<EraseResult<T>>;
  /** Records a new value for a text field and removes the old one from earlier revisions. */
  redact<T extends KindName<K>>(
    input: {
      actor: Actor;
      target: ExpectedTarget<T>;
      field: TextFieldOf<K, T>;
      value: JsonValue;
      reason?: string;
    },
    apply?: ApplyChange,
  ): Promise<RedactResult<T>>;
  /** Stores a reader's position. It moves only here, never when the reader reads. */
  acknowledge(input: {
    actor: Actor;
    reader: string;
    cursor: string;
  }): Promise<{ status: "acknowledged" } | Unavailable>;
  readerCursor(input: { actor: Actor; reader: string }): Promise<string | null>;
  /** The same operations inside a host transaction. */
  inTransaction(tx: SqlExecutor): ChangeHistoryClient<K>;
}

export interface ChangeHistoryService<K extends KindDefinitions = KindDefinitions> {
  forTenant(tenantId: string): ChangeHistoryClient<K>;
  /** Worker step: purges expired replay keys and finished prepared changes. */
  sweep(): Promise<{ status: "done" | "idle" }>;
  /** Deletes a batch of the tenant's rows; call again while it returns `retry`. */
  eraseTenant(tenantId: string): Promise<{ status: "done" | "retry" }>;
}

const defaultPage = 50;
const maxPage = 200;
const maxTtlMs = 30 * 60 * 1000;
const defaultRetentionMs = 30 * 24 * 60 * 60 * 1000;
const maxReason = 1000;
const maxSummary = 4000;
const maxTargets = 100;
const maxPins = 1000;
const sweepBatch = 500;
const eraseBatch = 1000;
const reservedOperations = new Set(["erase", "redact"]);
const digits = /^\d{1,20}$/;
const start: FeedPosition = { xid: "0", id: "0" };

const fail = (issue: { path: string; reason: string }) => invalidInput(issue.path, issue.reason);

/** Carries an outcome out of a savepoint so that it rolls back what the savepoint wrote. */
class Rollback<T> extends ChangeHistoryError {
  readonly outcome: T;

  constructor(outcome: T) {
    super("INVALID_INPUT", "Rolled back.");
    this.outcome = outcome;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** JSON with sorted keys, so a retry that orders keys differently hashes the same. */
function canonical(value: unknown, path: string): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidInput(path, "not_json");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonical(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (isObject(value) && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key], `${path}.${key}`)}`).join(",")}}`;
  }
  throw invalidInput(path, "not_json");
}

function jsonObject(value: unknown, path: string): JsonObject {
  if (value === undefined) return {};
  if (!isObject(value)) throw invalidInput(path, "not_object");
  return JSON.parse(canonical(value, path)) as JsonObject;
}

function assertActor(actor: unknown): asserts actor is Actor {
  if (!isObject(actor)) throw invalidInput("actor", "not_object");
  assertId(actor["type"], "actor.type", fail);
  assertId(actor["id"], "actor.id", fail);
}

function assertVersion(value: unknown, path: string, min: number): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw invalidInput(path, "not_version");
  }
}

function optionalText(value: unknown, path: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max) throw invalidInput(path, "too_long");
  return value;
}

function pageSize(limit: unknown): number {
  if (limit === undefined) return defaultPage;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > maxPage) {
    throw invalidInput("limit", "out_of_range");
  }
  return limit;
}

type FeedCursor = { x: string; i: string; s?: string };
const isFeedCursor = (value: JsonObject): value is FeedCursor =>
  typeof value["x"] === "string" &&
  digits.test(value["x"]) &&
  typeof value["i"] === "string" &&
  digits.test(value["i"]) &&
  (value["s"] === undefined || typeof value["s"] === "string");

function decodeFeedCursor(cursor: unknown): FeedCursor {
  const position = typeof cursor === "string" ? decodeCursor(cursor, isFeedCursor) : null;
  if (position === null) throw invalidInput("cursor", "malformed");
  return position;
}

const encodeFeed = (position: FeedPosition, snapshot: string | null) =>
  encodeCursor(
    snapshot === null
      ? { x: position.xid, i: position.id }
      : { x: position.xid, i: position.id, s: snapshot },
  );

function pinStatus(version: number, head: StoredHead | null): PinStatus {
  if (head === null) return "missing";
  if (head.state === "erased") return "erased";
  return head.version === version ? "unchanged" : "changed";
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const publicChange = ({ position: _position, ...change }: StoredChange): Change => change;

function publicPrepared(stored: StoredPrepared): PreparedChange {
  const {
    expired,
    summaryHash: _summaryHash,
    requestHash: _requestHash,
    key: _key,
    ...rest
  } = stored;
  return { ...rest, status: stored.status === "pending" && expired ? "expired" : stored.status };
}

/**
 * Creates the Change History service. Pass `kinds` as a literal: kind and field names become
 * literal types, so a misspelled kind or field fails to compile.
 */
export function createChangeHistory<const K extends KindDefinitions>(
  options: ChangeHistoryOptions<K>,
): ChangeHistoryService<K> {
  const { store, clock } = options;
  const kinds = new Map<string, { fields: ReadonlySet<string>; text: readonly string[] }>();
  for (const [kind, definition] of Object.entries(options.kinds)) {
    assertId(kind, "kinds", fail);
    const fields = new Set(definition.fields);
    const text = definition.text ?? [];
    if (fields.size === 0) throw invalidInput(`kinds.${kind}.fields`, "empty");
    for (const field of text) {
      if (!fields.has(field)) throw invalidInput(`kinds.${kind}.text`, "not_a_field");
    }
    kinds.set(kind, { fields, text });
  }
  if (typeof options.requestSecret !== "string" || options.requestSecret.length < 32) {
    throw invalidInput("requestSecret", "too_short");
  }
  const retentionMs = options.operationRetentionMs ?? defaultRetentionMs;
  assertVersion(retentionMs, "operationRetentionMs", 1);

  const encoder = new TextEncoder();
  const secret = crypto.subtle.importKey(
    "raw",
    encoder.encode(options.requestSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const keyedHash = async (text: string) =>
    hex(await crypto.subtle.sign("HMAC", await secret, encoder.encode(text)));

  function now(): Date | null {
    if (!clock) return null;
    const date = clock.now();
    if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
      throw invalidInput("clock", "invalid_date");
    }
    return new Date(date.getTime());
  }

  function kindOf(kind: unknown, path: string) {
    if (typeof kind !== "string") throw invalidInput(path, "unknown_kind");
    const definition = kinds.get(kind);
    if (!definition) throw invalidInput(path, "unknown_kind");
    return definition;
  }

  function targetOf(target: unknown, path = "target"): TargetRef {
    if (!isObject(target)) throw invalidInput(path, "not_object");
    kindOf(target["kind"], `${path}.kind`);
    assertId(target["id"], `${path}.id`, fail);
    return { kind: target["kind"] as string, id: target["id"] };
  }

  function expectedOf(target: unknown, path = "target"): ExpectedTarget {
    const ref = targetOf(target, path);
    const expected = (target as { expectedVersion?: unknown }).expectedVersion;
    assertVersion(expected, `${path}.expectedVersion`, 0);
    return { ...ref, expectedVersion: expected };
  }

  function distinct(targets: readonly TargetRef[], path: string) {
    const seen = new Set<string>();
    for (const target of targets) {
      const key = JSON.stringify([target.kind, target.id]);
      if (seen.has(key)) throw invalidInput(path, "duplicate_target");
      seen.add(key);
    }
  }

  function staleOrErased(head: StoredHead | null): Stale | Erased {
    return head?.state === "erased" ? { status: "erased", head } : { status: "stale", head };
  }

  function forTenant(tenantId: string): ChangeHistoryClient<K> {
    assertId(tenantId, "tenantId", fail);

    function client(
      bound: ChangeHistoryStoreTransaction | null,
      preparedId: string | null,
    ): ChangeHistoryClient<K> {
      const run = <T>(work: (tx: ChangeHistoryStoreTransaction) => Promise<T>): Promise<T> =>
        bound ? work(bound) : store.transaction(work);

      async function allowed(
        tx: ChangeHistoryStoreTransaction,
        actor: Actor,
        operation: ChangeHistoryOperation,
        target: TargetRef | null,
      ): Promise<boolean> {
        const verdict = await options.authorize({
          actor: { tenantId, type: actor.type, id: actor.id },
          operation,
          target:
            target === null
              ? null
              : ({ kind: target.kind, id: target.id } as TargetRef<KindName<K>>),
          tx: tx.executor,
        });
        return verdict === true;
      }

      async function allowedAll(
        tx: ChangeHistoryStoreTransaction,
        actor: Actor,
        operation: ChangeHistoryOperation,
        targets: readonly TargetRef[],
      ): Promise<boolean> {
        for (const target of targets) {
          if (!(await allowed(tx, actor, operation, target))) return false;
        }
        return true;
      }

      const readCommitted = (tx: ChangeHistoryStoreTransaction) =>
        assertReadCommitted(tx.executor).catch(rethrowIsolation);

      async function inSavepoint<T>(
        tx: ChangeHistoryStoreTransaction,
        work: (sp: ChangeHistoryStoreTransaction) => Promise<T>,
      ): Promise<T> {
        try {
          return await tx.savepoint(work);
        } catch (error) {
          if (error instanceof Rollback) return error.outcome as T;
          throw error;
        }
      }

      async function hostResult(apply: ApplyChange | undefined, tx: SqlExecutor) {
        if (!apply) return {};
        return jsonObject((await apply(tx)) ?? undefined, "result");
      }

      return {
        async record(input, apply) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.operation, "operation", fail);
          if (reservedOperations.has(input.operation)) throw invalidInput("operation", "reserved");
          assertId(input.key, "key", fail);
          const target = expectedOf(input.target);
          const { fields } = kindOf(target.kind, "target.kind");
          if (!isObject(input.changes)) throw invalidInput("changes", "not_object");
          const names = Object.keys(input.changes);
          if (names.length === 0) throw invalidInput("changes", "empty");
          for (const name of names) {
            if (!fields.has(name)) throw invalidInput(`changes.${name}`, "unknown_field");
          }
          const values = jsonObject(input.changes, "changes");
          const reason = optionalText(input.reason, "reason", maxReason);
          const actor = { type: input.actor.type, id: input.actor.id };
          const requestHash = await keyedHash(
            canonical(
              {
                operation: input.operation,
                target: [target.kind, target.id, target.expectedVersion],
                changes: values,
                reason,
                request: input.request ?? null,
              },
              "request",
            ),
          );
          const ref = { kind: target.kind, id: target.id };

          return run(async (tx) => {
            if (!(await allowed(tx, actor, "record", ref))) return { status: "unavailable" };
            await readCommitted(tx);
            return inSavepoint(tx, async (sp): Promise<RecordResult> => {
              const claim = await sp.claimOperation({
                tenantId,
                operation: input.operation,
                key: input.key,
                requestHash,
                target: ref,
                at: now(),
              });
              if (claim.status === "existing") {
                if (claim.requestHash !== requestHash) throw idempotencyConflict();
                return { status: "replayed", result: claim.result ?? {} };
              }
              const head = await sp.advanceHead(
                tenantId,
                ref,
                target.expectedVersion,
                actor,
                now(),
              );
              // Rolls back the key claim too, so a retry against the new version can use it.
              if (!head) throw new Rollback(staleOrErased(await sp.head(tenantId, ref)));
              const result = await hostResult(apply, sp.executor);
              const change = await sp.appendChange({
                tenantId,
                target: ref,
                version: head.version,
                operation: input.operation,
                values,
                actor,
                reason,
                createdAt: head.changedAt,
                preparedId,
              });
              await sp.completeOperation(tenantId, input.operation, input.key, result);
              return { status: "recorded", change: publicChange(change), result };
            });
          }) as never;
        },

        async adopt(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const target = targetOf(input.target);
          assertVersion(input.version, "version", 1);
          const actor = { type: input.actor.type, id: input.actor.id };
          return run(async (tx) => {
            if (!(await allowed(tx, actor, "adopt", target))) return { status: "unavailable" };
            const adopted = await tx.adoptHead(tenantId, target, input.version, actor, now());
            const head = (await tx.head(tenantId, target))!;
            return { status: adopted ? "adopted" : "exists", head };
          }) as never;
        },

        async head(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const target = targetOf(input.target);
          return run(async (tx) => {
            const head = await tx.head(tenantId, target);
            if (!head || !(await allowed(tx, input.actor, "read", target))) return null;
            return head;
          }) as never;
        },

        async history(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const target = targetOf(input.target);
          const limit = pageSize(input.limit);
          let before: number | null = null;
          if (input.cursor !== undefined && input.cursor !== null) {
            const position = decodeCursor(
              input.cursor,
              (value): value is { v: number } =>
                typeof value["v"] === "number" && Number.isSafeInteger(value["v"]),
            );
            if (position === null) throw invalidInput("cursor", "malformed");
            before = position.v;
          }
          return run(async (tx) => {
            const head = await tx.head(tenantId, target);
            if (!head || !(await allowed(tx, input.actor, "read", target))) return null;
            const found = await tx.history(tenantId, target, before, limit + 1);
            const items = found.slice(0, limit);
            const last = items.at(-1);
            const more = found.length > limit && last !== undefined;
            return { items, nextCursor: more ? encodeCursor({ v: last.version }) : null };
          });
        },

        async changesSince(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const limit = pageSize(input.limit);
          let kindsFilter: string[] | null = null;
          if (input.kinds !== undefined) {
            if (!Array.isArray(input.kinds) || input.kinds.length === 0) {
              throw invalidInput("kinds", "empty");
            }
            kindsFilter = input.kinds.map((kind, index) => {
              kindOf(kind, `kinds[${index}]`);
              return kind;
            });
          }
          let after = start;
          let snapshotId: string | null = null;
          if (input.cursor !== undefined && input.cursor !== null) {
            const cursor = decodeFeedCursor(input.cursor);
            after = { xid: cursor.x, id: cursor.i };
            snapshotId = cursor.s ?? null;
          }
          if (input.snapshot !== undefined) {
            assertId(input.snapshot, "snapshot", fail);
            if (snapshotId !== null && snapshotId !== input.snapshot) {
              throw invalidInput("snapshot", "cursor_mismatch");
            }
            snapshotId = input.snapshot;
          }
          return run(async (tx) => {
            if (!(await allowed(tx, input.actor, "feed", null))) return null;
            if (snapshotId !== null && !(await tx.snapshot(tenantId, snapshotId))) return null;
            const watermark = await tx.watermark();
            const found = await tx.feed(tenantId, {
              after,
              watermark,
              kinds: kindsFilter,
              limit: limit + 1,
              snapshotId,
            });
            const items = found.slice(0, limit);
            const more = found.length > limit;
            let next = items.at(-1)?.position ?? after;
            // A short page returned every row below the watermark, so the next read can start
            // there and skip rows the kind filter left out.
            if (!more && BigInt(watermark) > BigInt(next.xid)) next = { xid: watermark, id: "0" };
            return {
              items: items.map(publicChange) as Change<KindName<K>>[],
              nextCursor: encodeFeed(next, snapshotId),
              more,
            };
          });
        },

        async feedStatus(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          return run(async (tx) => {
            if (!(await allowed(tx, input.actor, "feed", null))) return null;
            return { heldSince: await tx.heldSince(tenantId, await tx.watermark()) };
          });
        },

        async beginSnapshot() {
          // The snapshot must be the one the host's own reads run under.
          if (!bound) throw transactionRequired();
          const tx = bound;
          const captured = await tx.captureSnapshot();
          return {
            async save(input) {
              if (!isObject(input)) throw invalidInput("input", "not_object");
              assertActor(input.actor);
              assertId(input.label, "label", fail);
              if (!Array.isArray(input.pin) || input.pin.length > maxPins) {
                throw invalidInput("pin", "out_of_range");
              }
              const pins = input.pin.map((pin, index) => {
                const target = targetOf(pin, `pin[${index}]`);
                assertVersion(pin.version, `pin[${index}].version`, 1);
                return { ...target, version: pin.version };
              });
              distinct(pins, "pin");
              if (!(await allowed(tx, input.actor, "snapshot", null))) {
                return { status: "unavailable" };
              }
              const id = randomId();
              const saved = await tx.saveSnapshot({
                tenantId,
                id,
                label: input.label,
                snap: captured.snap,
                xid: captured.xid,
                pins,
                actor: { type: input.actor.type, id: input.actor.id },
                at: now(),
              });
              if (!saved) return { status: "label_taken" };
              return { status: "saved", snapshot: (await tx.snapshot(tenantId, id))! };
            },
          } as SnapshotDraft<KindName<K>>;
        },

        async checkSnapshot(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.id, "id", fail);
          return run(async (tx) => {
            if (!(await allowed(tx, input.actor, "snapshot", null))) return null;
            const snapshot = await tx.snapshot(tenantId, input.id);
            if (!snapshot) return null;
            const heads = await tx.heads(tenantId, snapshot.pins);
            const byTarget = new Map(
              heads.map((head) => [JSON.stringify([head.kind, head.id]), head]),
            );
            const items = snapshot.pins.map((pin) => {
              const head = byTarget.get(JSON.stringify([pin.kind, pin.id])) ?? null;
              const status = pinStatus(pin.version, head);
              return { ...pin, status, head };
            });
            return { snapshot, items } as SnapshotCheck<KindName<K>>;
          });
        },

        async prepare(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.action, "action", fail);
          assertId(input.key, "key", fail);
          if (!Array.isArray(input.targets) || input.targets.length === 0) {
            throw invalidInput("targets", "empty");
          }
          if (input.targets.length > maxTargets) throw invalidInput("targets", "out_of_range");
          const targets = input.targets.map((target, index) =>
            expectedOf(target, `targets[${index}]`),
          );
          distinct(targets, "targets");
          const params = jsonObject(input.params, "params");
          if (typeof input.summary !== "string" || input.summary.length === 0) {
            throw invalidInput("summary", "empty");
          }
          if (input.summary.length > maxSummary) throw invalidInput("summary", "too_long");
          const ttlMs = input.ttlMs ?? maxTtlMs;
          if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > maxTtlMs) {
            throw invalidInput("ttlMs", "out_of_range");
          }
          const actor = { type: input.actor.type, id: input.actor.id };
          const pinned = targets.map((target) => ({
            kind: target.kind,
            id: target.id,
            version: target.expectedVersion,
          }));
          const requestHash = await keyedHash(
            canonical(
              {
                action: input.action,
                targets: pinned.map((pin) => [pin.kind, pin.id, pin.version]),
                params,
                summary: input.summary,
                ttlMs,
                request: input.request ?? null,
              },
              "request",
            ),
          );
          const summaryHash = await keyedHash(input.summary);

          return run(async (tx) => {
            if (!(await allowedAll(tx, actor, "prepare", targets)))
              return { status: "unavailable" };
            async function replay(): Promise<PrepareResult | null> {
              const existing = await tx.preparedByKey(tenantId, input.key, now());
              if (!existing) return null;
              if (existing.requestHash !== requestHash) throw idempotencyConflict();
              return { status: "replayed", prepared: publicPrepared(existing) };
            }
            const prior = await replay();
            if (prior) return prior;

            const heads = await tx.heads(tenantId, targets);
            for (const target of targets) {
              const head = heads.find((h) => h.kind === target.kind && h.id === target.id) ?? null;
              const ref = { kind: target.kind, id: target.id };
              if (head?.state === "erased") return { status: "erased", head, target: ref };
              if ((head?.version ?? 0) !== target.expectedVersion) {
                return { status: "stale", head, target: ref };
              }
            }

            const id = randomId();
            const inserted = await tx.insertPrepared({
              tenantId,
              id,
              key: input.key,
              action: input.action,
              targets: pinned,
              params,
              summary: input.summary,
              summaryHash,
              requestHash,
              actor,
              ttlMs,
              at: now(),
            });
            if (!inserted) return (await replay())!;
            const stored = (await tx.prepared(tenantId, id, now()))!;
            return { status: "prepared", prepared: publicPrepared(stored) };
          }) as never;
        },

        async getPrepared(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.id, "id", fail);
          return run(async (tx) => {
            const stored = await tx.prepared(tenantId, input.id, now());
            if (!stored || !(await allowedAll(tx, input.actor, "read", stored.targets)))
              return null;
            return publicPrepared(stored) as PreparedChange<KindName<K>>;
          });
        },

        async confirm(input, apply) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.id, "id", fail);
          if (typeof apply !== "function") throw invalidInput("apply", "not_function");
          const actor = { type: input.actor.type, id: input.actor.id };

          return run(async (tx): Promise<ConfirmResult> => {
            await readCommitted(tx);
            // Read the targets first, without a lock. Every path locks heads before prepared
            // rows: erasure locks a head and then clears the summaries of actions pinning it,
            // so locking this action first could deadlock against an erasing confirmation.
            const pinned = await tx.prepared(tenantId, input.id, now());
            // Checked before the status, so a person who may not confirm learns nothing, and
            // a refusal leaves the action pending for someone who may.
            if (!pinned || !(await allowedAll(tx, actor, "confirm", pinned.targets))) {
              return { status: "unavailable" };
            }
            // The locks hold until commit, so no write lands between the check and the effect.
            const heads = await tx.heads(tenantId, pinned.targets, true);
            // Racing confirmations queue on the heads, then here; the second one sees the
            // first one's outcome.
            const stored = await tx.prepared(tenantId, input.id, now(), true);
            if (!stored) return { status: "unavailable" };
            if (stored.status === "confirmed") {
              return { status: "already_confirmed", result: stored.result ?? {} };
            }
            if (stored.status === "cancelled") return { status: "cancelled" };
            if (stored.status === "refused") return { status: "refused", reason: stored.refusal! };

            // Refusals are written outside the effect's savepoint so they commit: an expired
            // or stale action can never run later.
            const refuse = (refusal: "expired" | "stale") =>
              tx.settlePrepared(tenantId, stored.id, {
                status: "refused",
                refusal,
                result: null,
                actor,
                at: now(),
              });
            if (stored.expired) {
              await refuse("expired");
              return { status: "expired" };
            }
            for (const pin of stored.targets) {
              const head = heads.find((h) => h.kind === pin.kind && h.id === pin.id) ?? null;
              if (head?.state === "erased" || (head?.version ?? 0) !== pin.version) {
                await refuse("stale");
                return { status: "stale", head, target: { kind: pin.kind, id: pin.id } };
              }
            }

            return tx.savepoint(async (sp) => {
              const result = jsonObject(
                (await apply({
                  tx: sp.executor,
                  history: client(sp, stored.id),
                  prepared: publicPrepared(stored) as PreparedChange<KindName<K>>,
                })) ?? undefined,
                "result",
              );
              await sp.settlePrepared(tenantId, stored.id, {
                status: "confirmed",
                refusal: null,
                result,
                actor,
                at: now(),
              });
              return { status: "confirmed", result };
            });
          }) as never;
        },

        async cancel(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.id, "id", fail);
          const actor = { type: input.actor.type, id: input.actor.id };
          return run(async (tx): Promise<CancelResult> => {
            const stored = await tx.prepared(tenantId, input.id, now(), true);
            if (!stored || !(await allowedAll(tx, actor, "cancel", stored.targets))) {
              return { status: "unavailable" };
            }
            if (stored.status !== "pending") {
              return { status: "not_pending", prepared: publicPrepared(stored) };
            }
            await tx.settlePrepared(tenantId, stored.id, {
              status: "cancelled",
              refusal: null,
              result: null,
              actor,
              at: now(),
            });
            return { status: "cancelled" };
          }) as never;
        },

        async erase(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const target = targetOf(input.target);
          const { text } = kindOf(target.kind, "target.kind");
          const reason = optionalText(input.reason, "reason", maxReason);
          const actor = { type: input.actor.type, id: input.actor.id };
          return run(async (tx) => {
            if (!(await allowed(tx, actor, "erase", target))) return { status: "unavailable" };
            await readCommitted(tx);
            return inSavepoint(tx, async (sp): Promise<EraseResult> => {
              const [head] = await sp.heads(tenantId, [target], true);
              if (!head) return { status: "unavailable" };
              if (head.state === "erased") return { status: "already_erased", head };
              await sp.removeValues(tenantId, target, text, true);
              await sp.clearSummaries(tenantId, target);
              // Their hashes cover the erased text, and a replay must not hand back refs to it.
              await sp.forgetOperations(tenantId, target);
              const erased = (await sp.advanceHead(
                tenantId,
                target,
                head.version,
                actor,
                now(),
                "erased",
              ))!;
              await sp.appendChange({
                tenantId,
                target,
                version: erased.version,
                operation: "erase",
                values: {},
                actor,
                reason,
                createdAt: erased.changedAt,
                preparedId,
              });
              return { status: "erased", head: erased };
            });
          }) as never;
        },

        async redact(input, apply) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          const target = expectedOf(input.target);
          const { text } = kindOf(target.kind, "target.kind");
          if (typeof input.field !== "string" || !text.includes(input.field)) {
            throw invalidInput("field", "not_text_field");
          }
          const field: string = input.field;
          const values = jsonObject({ [field]: input.value ?? null }, "value");
          const reason = optionalText(input.reason, "reason", maxReason);
          const actor = { type: input.actor.type, id: input.actor.id };
          const ref = { kind: target.kind, id: target.id };
          return run(async (tx) => {
            if (!(await allowed(tx, actor, "redact", ref))) return { status: "unavailable" };
            await readCommitted(tx);
            return inSavepoint(tx, async (sp): Promise<RedactResult> => {
              const head = await sp.advanceHead(
                tenantId,
                ref,
                target.expectedVersion,
                actor,
                now(),
              );
              if (!head) throw new Rollback(staleOrErased(await sp.head(tenantId, ref)));
              // Earlier revisions still hold the removed span, and operation hashes cover it.
              await sp.removeValues(tenantId, ref, [field], false);
              await sp.forgetOperations(tenantId, ref);
              const result = await hostResult(apply, sp.executor);
              const change = await sp.appendChange({
                tenantId,
                target: ref,
                version: head.version,
                operation: "redact",
                values,
                actor,
                reason,
                createdAt: head.changedAt,
                preparedId,
              });
              return { status: "redacted", change: publicChange(change), result };
            });
          }) as never;
        },

        async acknowledge(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.reader, "reader", fail);
          const cursor = decodeFeedCursor(input.cursor);
          if (cursor.s !== undefined) throw invalidInput("cursor", "snapshot_cursor");
          return run(async (tx) => {
            if (!(await allowed(tx, input.actor, "acknowledge", null))) {
              return { status: "unavailable" };
            }
            await tx.setReaderPosition(
              tenantId,
              input.reader,
              { xid: cursor.x, id: cursor.i },
              now(),
            );
            return { status: "acknowledged" };
          });
        },

        async readerCursor(input) {
          if (!isObject(input)) throw invalidInput("input", "not_object");
          assertActor(input.actor);
          assertId(input.reader, "reader", fail);
          return run(async (tx) => {
            if (!(await allowed(tx, input.actor, "feed", null))) return null;
            const position = await tx.readerPosition(tenantId, input.reader);
            return position === null ? null : encodeFeed(position, null);
          });
        },

        inTransaction: (tx) => client(store.inTransaction(tx), preparedId),
      };
    }

    return client(null, null);
  }

  return {
    forTenant,
    async sweep() {
      const current = clock ? clock.now() : new Date();
      const removed = await store.sweep({
        olderThan: new Date(current.getTime() - retentionMs),
        limit: sweepBatch,
      });
      return { status: removed > 0 ? "done" : "idle" };
    },
    async eraseTenant(tenantId) {
      assertId(tenantId, "tenantId", fail);
      return { status: await store.eraseTenant(tenantId, eraseBatch) };
    },
  };
}
