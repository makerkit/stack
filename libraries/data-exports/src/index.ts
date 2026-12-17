import {
  assertId,
  defaultRetryPolicy,
  isPermanentFailure,
  isStackError,
  retryDelay,
} from "@makerkit/stack-kit";
import type { Clock, RetryPolicy } from "@makerkit/stack-kit";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { csvBatch, csvRow, invalidPage } from "./csv.ts";
import type { CsvRow, FormulaEscaping } from "./csv.ts";
import { DataExportsError, invalidId, invalidInput, isDataExportsError } from "./errors.ts";

export type { CsvCell, CsvRow, FormulaEscaping } from "./csv.ts";
export type { DataExportsErrorCode } from "./errors.ts";
export { DataExportsError, isDataExportsError } from "./errors.ts";

/** The operations the `authorize` hook is asked about. */
export type ExportOperation = "request" | "advance" | "read" | "download" | "cancel";

/** The persisted state of an export run. */
export type RunStatus = "queued" | "ready" | "cancelled" | "failed";

/** Identifies one export inside a tenant. */
export interface ExportScope {
  readonly tenantId: string;
  readonly id: string;
}

/** Identifies one exact run of an export ID, which is reused after a purge. */
export interface RunIdentity extends ExportScope {
  readonly generation: string;
}

/**
 * A stored run, as the store reads it. Internal to the SDK and its workers: send
 * {@link ExportStatus} to clients instead.
 */
export interface ExportRun extends RunIdentity {
  readonly actorId: string;
  readonly snapshot: string;
  readonly columns: readonly string[];
  readonly formulaEscaping: FormulaEscaping;
  readonly expiresAt: Date;
  readonly status: RunStatus;
  /** Index of the next part to write; part 0 is the header. */
  readonly nextPart: number;
  readonly cursor: string | null;
  readonly rows: number;
  /** Failed reads of the current page. */
  readonly attempts: number;
}

/** A new run, as the SDK hands it to the store. */
export interface NewRun extends ExportScope {
  readonly actorId: string;
  readonly snapshot: string;
  readonly columns: readonly string[];
  readonly formulaEscaping: FormulaEscaping;
  readonly expiresAt: Date;
  /** The rendered CSV header, stored as part 0. */
  readonly header: string;
}

/** One page of CSV text to append at the run's `nextPart`. */
export interface StoredPage {
  readonly text: string;
  readonly count: number;
  readonly next: string | null;
}

/** Inputs to {@link DataExportsStore.purgeExpired}. */
export interface StorePurge {
  /** `null` sweeps every tenant. */
  readonly tenantId: string | null;
  readonly before: Date;
  readonly runLimit: number;
  readonly partLimit: number;
}

/** How many runs and parts a purge removed. */
export interface PurgeResult {
  /** Runs removed completely. A large run is trimmed across calls before it is removed. */
  readonly runs: number;
  /** Parts removed, including the parts of removed runs. */
  readonly parts: number;
}

/**
 * Persistence port of the SDK. `postgresDataExportsStore` from `@makerkit/data-exports/postgres`
 * implements it. Every method that depends on expiry takes the caller's `now`, so the SDK and
 * the database agree on one clock per call.
 */
export interface DataExportsStore {
  /** The same store bound to a host transaction. */
  inTransaction(tx: SqlExecutor): DataExportsStore;
  /** The database clock, used when no `clock` is injected. */
  currentTime(): Promise<Date>;
  create(run: NewRun): Promise<{ status: "created" | "duplicate" | "key_conflict" }>;
  /** The live (unexpired) run with this ID, in any status. */
  get(scope: ExportScope, now: Date): Promise<ExportRun | null>;
  /** Appends a page at `run.nextPart` if the run is still queued at that position. */
  append(
    run: RunIdentity & { readonly nextPart: number },
    page: StoredPage,
    now: Date,
  ): Promise<{ status: "appended" | "stale" }>;
  /** Counts a failed page read; marks the run failed when `permanent` or out of attempts. */
  recordFailure(
    run: RunIdentity & { readonly nextPart: number },
    input: { readonly permanent: boolean; readonly maxAttempts: number },
    now: Date,
  ): Promise<{ status: "retry"; attempts: number } | { status: "failed" } | { status: "stale" }>;
  /** A part of a ready, live run. */
  part(run: RunIdentity, index: number, now: Date): Promise<string | null>;
  cancel(run: RunIdentity, now: Date): Promise<{ status: "cancelled" | "stale" }>;
  purgeExpired(input: StorePurge): Promise<PurgeResult>;
}

/** What the `authorize` hook is asked. */
export interface ExportAuthorization extends ExportScope {
  /** The authenticated actor: the caller, or the requester when a worker advances the run. */
  readonly actor: string;
  readonly operation: ExportOperation;
  /**
   * The exact run being accessed. Absent when no live run exists (or before a status
   * lookup), so the hook checks access to the tenant and ID only.
   */
  readonly generation?: string;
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

/** A page of source rows returned by the host. */
export interface Page {
  readonly rows: readonly CsvRow[];
  /** The cursor after this page, or `null` for the last page. */
  readonly next: string | null;
}

/** What `readPage` is asked to read. */
export interface PageRequest extends RunIdentity {
  /** Use the joined transaction for database-backed snapshot reads. */
  readonly tx?: SqlExecutor;
  readonly actorId: string;
  readonly snapshot: string;
  readonly columns: readonly string[];
  /** The cursor after the previous page, or `null` for the first page. */
  readonly after: string | null;
  readonly limit: number;
}

/** Options for {@link createDataExports}. */
export interface DataExportsOptions {
  readonly store: DataExportsStore;
  authorize(input: ExportAuthorization): Promise<AuthorizationDecision>;
  /** Reads the next page of the host's frozen snapshot. Throw `PermanentFailure` to give up. */
  readPage(input: PageRequest): Promise<Page>;
  /** Defaults to the database clock. */
  readonly clock?: Clock;
  /** Retries of failed page reads. Defaults to 5 attempts. Maximum 2,147,483,647. */
  readonly retry?: RetryPolicy;
}

/** A new export request. */
export interface ExportRequestInput {
  readonly id: string;
  /** The authenticated actor requesting the export. */
  readonly actorId: string;
  /** Host-owned identifier of the frozen source snapshot. */
  readonly snapshot: string;
  /** Header names, 1 to 100. */
  readonly columns: readonly string[];
  readonly expiresAt: Date | string;
  /** Defaults to `"prefix"`. */
  readonly formulaEscaping?: FormulaEscaping;
}

/** An actor's access to one export. */
export interface ExportAccess {
  readonly id: string;
  readonly actorId: string;
}

/** The client-safe view of an export, without cursors, snapshots or generations. */
export interface ExportStatus {
  readonly id: string;
  /** `failed` means a page read failed permanently or ran out of attempts. */
  readonly status: "queued" | "ready" | "failed";
  readonly columns: readonly string[];
  /** Data rows written so far. */
  readonly rows: number;
  readonly expiresAt: string;
}

/**
 * Why a worker step did not write its page.
 *
 * - `READ_FAILED`: `readPage` threw.
 * - `INVALID_PAGE`: `readPage` returned rows or a cursor the SDK cannot store. Permanent.
 * - `PAGE_TOO_LARGE`: the page renders to more than 1 MiB of CSV. Retry with a smaller `limit`.
 */
export type AdvanceFailureCode = "READ_FAILED" | "INVALID_PAGE" | "PAGE_TOO_LARGE";

/**
 * The outcome of one worker step.
 *
 * - `more`: a page was written; schedule another step.
 * - `done`: the last page was written; the export is ready.
 * - `idle`: nothing to do (missing, expired, cancelled, failed or ready).
 * - `lease_lost`: another worker wrote this page first.
 * - `retry`: the page was not written; schedule another step after `delayMs`.
 * - `failed`: the page failed permanently or ran out of attempts; the run is failed.
 */
export type AdvanceResult =
  | { readonly status: "more" | "done" | "idle" | "lease_lost" }
  | {
      readonly status: "retry";
      readonly delayMs: number;
      readonly code: Exclude<AdvanceFailureCode, "INVALID_PAGE">;
    }
  | { readonly status: "failed"; readonly code: AdvanceFailureCode };

/** Options for a purge sweep. */
export interface PurgeOptions {
  /** Purge runs that expired at or before this instant. Defaults to now; never in the future. */
  readonly before?: Date | string;
  /** Runs per call, 1 to 100. Defaults to 20. */
  readonly runLimit?: number;
  /** Parts per call, from `runLimit` to 1000. Defaults to 200. */
  readonly partLimit?: number;
}

/** The tenant-scoped client returned by {@link DataExportsService.forTenant}. */
export interface DataExportsClient {
  readonly tenantId: string;
  /** The same client bound to a host transaction. Both hooks receive it as `tx`. */
  inTransaction(tx: SqlExecutor): DataExportsClient;
  /** Records a request. An identical retry returns `duplicate`; a different one throws `KEY_CONFLICT`. */
  request(input: ExportRequestInput): Promise<{ status: "created" | "duplicate" }>;
  /** The client-safe view of a live export. Throws `NOT_FOUND`. */
  status(access: ExportAccess): Promise<ExportStatus>;
  /** Worker step: reads one page and appends it. */
  advance(input: { readonly id: string; readonly limit?: number }): Promise<AdvanceResult>;
  /** Cancels a live export. Throws `NOT_FOUND`. */
  cancel(access: ExportAccess): Promise<{ status: "cancelled" }>;
  /**
   * The CSV bytes of a ready export, one part per chunk. Authorizes before returning and again
   * before each part. Throws `NOT_FOUND` or `NOT_READY`.
   */
  download(access: ExportAccess): Promise<AsyncGenerator<Uint8Array, void, undefined>>;
  /** {@link download} as a `ReadableStream`, ready for `new Response(stream)`. */
  downloadStream(access: ExportAccess): Promise<ReadableStream<Uint8Array>>;
  /** Removes this tenant's expired runs. */
  purgeExpired(options?: PurgeOptions): Promise<PurgeResult>;
}

/** The tenant-agnostic service returned by {@link createDataExports}. */
export interface DataExportsService {
  forTenant(tenantId: string): DataExportsClient;
  /** Removes expired runs of every tenant, oldest first. Call it from a recurring sweep. */
  purgeExpired(options?: PurgeOptions): Promise<PurgeResult>;
}

const maxSnapshotLength = 512;
const maxColumnNameLength = 128;
const maxColumns = 100;
const maxCursorLength = 1024;
const maxBatchSize = 1000;
const defaultBatchSize = 250;
const textEncoder = new TextEncoder();

function assertText(value: unknown, path: string, maxLength: number): asserts value is string {
  if (typeof value !== "string") throw invalidInput(path, "not_string");
  if (value.trim() === "") throw invalidInput(path, "empty");
  if (value.length > maxLength) throw invalidInput(path, "too_long");
  if (value.includes("\0") || !value.isWellFormed()) throw invalidInput(path, "malformed");
}

// A calendar date denotes UTC midnight. A date-time needs an explicit offset.
const isoDate =
  /^(\d{4}-\d{2}-\d{2})(?:[Tt](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/;

function toDate(value: unknown, path: string): Date {
  if (typeof value === "string") {
    const day = isoDate.exec(value)?.[1];
    if (!day || day.startsWith("0000")) throw invalidInput(path, "invalid_date");
    // Date.parse normalizes impossible days such as February 30. Check the local
    // calendar day separately, before the offset can shift it across midnight.
    const midnight = new Date(day);
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) {
      throw invalidInput(path, "invalid_date");
    }
  } else if (!(value instanceof Date)) {
    throw invalidInput(path, "not_date");
  }
  const date = new Date(value);
  if (
    !Number.isFinite(date.getTime()) ||
    date.getUTCFullYear() < 1 ||
    date.getUTCFullYear() > 9999
  ) {
    throw invalidInput(path, "invalid_date");
  }
  return date;
}

function parseAccess(access: ExportAccess): ExportAccess {
  if (typeof access !== "object" || access === null) throw invalidInput("access", "not_object");
  const { id, actorId } = access;
  assertId(id, "id", invalidId);
  assertId(actorId, "actorId", invalidId);
  return { id, actorId };
}

function assertLimit(value: number, path: string, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidInput(path, "out_of_range");
  }
}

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

function notFound(cause?: DataExportsError): DataExportsError {
  return new DataExportsError("NOT_FOUND", "Export not found.", cause ? { cause } : {});
}

/** The validated fields of a request, before authorization and the expiry check. */
interface ParsedRequest extends ExportAccess {
  readonly snapshot: string;
  readonly columns: readonly string[];
  readonly formulaEscaping: FormulaEscaping;
  readonly expiresAt: Date;
}

function parseRequest(input: ExportRequestInput): ParsedRequest {
  if (typeof input !== "object" || input === null) throw invalidInput("input", "not_object");
  const access = parseAccess(input);
  const { snapshot, columns: names } = input;
  assertText(snapshot, "snapshot", maxSnapshotLength);
  if (!Array.isArray(names)) throw invalidInput("columns", "not_array");
  if (names.length === 0 || names.length > maxColumns) {
    throw invalidInput("columns", "out_of_range");
  }
  const columns = [...names];
  for (const [index, column] of columns.entries()) {
    assertText(column, `columns[${index}]`, maxColumnNameLength);
  }
  const formulaEscaping = input.formulaEscaping ?? "prefix";
  if (formulaEscaping !== "prefix" && formulaEscaping !== "none") {
    throw invalidInput("formulaEscaping", "unknown");
  }
  const expiresAt = toDate(input.expiresAt, "expiresAt");
  return { ...access, snapshot, columns, formulaEscaping, expiresAt };
}

/** Capture the checkpoint together with the bytes before yielding to another host hook. */
function renderPage(page: Page, run: ExportRun, limit: number): StoredPage {
  if (typeof page !== "object" || page === null) {
    throw invalidPage("not_page");
  }
  const { rows, next } = page;
  if (!Array.isArray(rows)) throw invalidPage("not_page");
  const count = rows.length;
  if (count > limit) throw invalidPage("too_many_rows");
  if (next !== null) {
    if (count === 0 || next === run.cursor) throw invalidPage("stalled");
    if (
      typeof next !== "string" ||
      next.length === 0 ||
      next.length > maxCursorLength ||
      next.includes("\0") ||
      !next.isWellFormed()
    ) {
      throw invalidPage("invalid_cursor");
    }
  }
  return { text: csvBatch(rows, run.columns.length, run.formulaEscaping), count, next };
}

/** A run the SDK treats as existing. */
type LiveRun = ExportRun & { readonly status: ExportStatus["status"] };

function toStatus(run: LiveRun): ExportStatus {
  return {
    id: run.id,
    status: run.status,
    columns: [...run.columns],
    rows: run.rows,
    expiresAt: run.expiresAt.toISOString(),
  };
}

/** Expired runs are filtered by the store; cancelled runs are treated as missing. */
function isLive(run: ExportRun | null): run is LiveRun {
  return run !== null && run.status !== "cancelled";
}

/**
 * Creates the checkpointed CSV export service. Call `forTenant` with the tenant from the
 * authenticated server context.
 */
export function createDataExports(options: DataExportsOptions): DataExportsService {
  const { maxAttempts, initialDelayMs, maxDelayMs, multiplier } =
    options.retry ?? defaultRetryPolicy;
  const retry = { maxAttempts, initialDelayMs, maxDelayMs, multiplier };
  try {
    retryDelay(retry, 1);
  } catch (error) {
    if (!isStackError(error, "INVALID_INPUT")) throw error;
    throw new DataExportsError("INVALID_INPUT", "Invalid retry policy.", {
      details: error.details,
      cause: error,
    });
  }
  if (retry.maxAttempts > 2_147_483_647) throw invalidInput("retry.maxAttempts", "out_of_range");

  async function now(store: DataExportsStore): Promise<Date> {
    return options.clock ? toDate(options.clock.now(), "clock") : store.currentTime();
  }

  async function purge(
    store: DataExportsStore,
    tenantId: string | null,
    purgeOptions: PurgeOptions = {},
  ): Promise<PurgeResult> {
    if (typeof purgeOptions !== "object" || purgeOptions === null || Array.isArray(purgeOptions)) {
      throw invalidInput("options", "not_object");
    }
    const runLimit = purgeOptions.runLimit ?? 20;
    const partLimit = purgeOptions.partLimit ?? 200;
    assertLimit(runLimit, "runLimit", 1, 100);
    assertLimit(partLimit, "partLimit", runLimit, 1000);
    const { before: cutoff } = purgeOptions;
    const requested = cutoff === undefined ? undefined : toDate(cutoff, "before");
    const current = await now(store);
    const before = requested ?? current;
    if (before.getTime() > current.getTime()) throw invalidInput("before", "in_future");
    return store.purgeExpired({ tenantId, before, runLimit, partLimit });
  }

  function client(tenantId: string, store: DataExportsStore, tx?: SqlExecutor): DataExportsClient {
    async function authorize(
      actor: string,
      operation: ExportOperation,
      id: string,
      generation?: string,
    ): Promise<void> {
      const decision = await options.authorize({
        tenantId,
        id,
        actor,
        operation,
        ...(generation === undefined ? {} : { generation }),
        ...(tx === undefined ? {} : { tx }),
      });
      if (decision === true) return;
      const reason = denialReason(decision);
      throw notFound(
        new DataExportsError("FORBIDDEN", "The authorize hook denied access.", {
          details: { operation, reason },
        }),
      );
    }

    /**
     * Finds the live run and authorizes the operation against its generation. Reads also
     * authorize before the lookup; other operations authorize the bare scope when no run is
     * live, so a denial cannot reveal whether the run exists.
     */
    async function findAuthorizedRun(
      access: ExportAccess,
      operation: "read" | "download" | "cancel",
      at: Date,
    ): Promise<LiveRun> {
      if (operation === "read") await authorize(access.actorId, operation, access.id);
      const run = await store.get({ tenantId, id: access.id }, at);
      if (!isLive(run)) {
        if (operation !== "read") await authorize(access.actorId, operation, access.id);
        throw notFound();
      }
      await authorize(access.actorId, operation, access.id, run.generation);
      return run;
    }

    async function* parts(access: ExportAccess, run: ExportRun) {
      for (let index = 0; index < run.nextPart; index++) {
        // Each part is authorized and read at its own time, so revocation, cancellation and
        // expiry stop a download midway.
        await authorize(access.actorId, "download", run.id, run.generation);
        const part = await store.part(run, index, await now(store));
        if (part === null) throw notFound();
        yield textEncoder.encode(part);
      }
    }

    /** Counts a failed attempt at the run's next page and reports what the worker should do next. */
    async function recordFailure(
      run: ExportRun,
      code: AdvanceFailureCode,
      permanent: boolean,
    ): Promise<AdvanceResult> {
      const recorded = await store.recordFailure(
        run,
        { permanent, maxAttempts: retry.maxAttempts },
        await now(store),
      );
      if (recorded.status === "stale") return { status: "lease_lost" };
      if (recorded.status === "failed" || code === "INVALID_PAGE") {
        return { status: "failed", code };
      }
      return { status: "retry", delayMs: retryDelay(retry, recorded.attempts) ?? 0, code };
    }

    async function download(input: ExportAccess) {
      const access = parseAccess(input);
      const run = await findAuthorizedRun(access, "download", await now(store));
      if (run.status !== "ready") {
        throw new DataExportsError("NOT_READY", "The export is not ready.", {
          details: { status: run.status },
        });
      }
      return parts(access, run);
    }

    return {
      tenantId,
      inTransaction(bound) {
        return client(tenantId, store.inTransaction(bound), bound);
      },

      async request(input) {
        const request = parseRequest(input);
        await authorize(request.actorId, "request", request.id);
        if (request.expiresAt.getTime() <= (await now(store)).getTime()) {
          throw invalidInput("expiresAt", "not_in_future");
        }
        const created = await store.create({
          tenantId,
          ...request,
          header: csvRow(request.columns, request.formulaEscaping),
        });
        if (created.status === "key_conflict") {
          throw new DataExportsError("KEY_CONFLICT", "The export ID is taken by another request.");
        }
        return { status: created.status };
      },

      async status(input) {
        const access = parseAccess(input);
        const at = await now(store);
        const run = await findAuthorizedRun(access, "read", at);
        // The run may have changed while authorizing; return it only if it is still the authorized one.
        const current = await store.get(run, at);
        if (!isLive(current) || current.generation !== run.generation) throw notFound();
        return toStatus(current);
      },

      async advance(input) {
        if (typeof input !== "object" || input === null) throw invalidInput("input", "not_object");
        const { id } = input;
        assertId(id, "id", invalidId);
        const limit = input.limit ?? defaultBatchSize;
        assertLimit(limit, "limit", 1, maxBatchSize);

        // One instant per write step, so the lookup and its write agree on expiry. Reading a page
        // can outlast the export, so the write after it reads the clock again.
        const at = await now(store);
        const run = await store.get({ tenantId, id }, at);
        if (!isLive(run) || run.status !== "queued") return { status: "idle" };
        await authorize(run.actorId, "advance", run.id, run.generation);

        let page: Page;
        try {
          page = await options.readPage({
            tenantId,
            id: run.id,
            generation: run.generation,
            actorId: run.actorId,
            snapshot: run.snapshot,
            columns: [...run.columns],
            after: run.cursor,
            limit,
            ...(tx === undefined ? {} : { tx }),
          });
        } catch (error) {
          return recordFailure(run, "READ_FAILED", isPermanentFailure(error));
        }
        let rendered: StoredPage;
        try {
          rendered = renderPage(page, run, limit);
        } catch (error) {
          // Reading a frozen snapshot again returns the same invalid page, so it is permanent.
          if (isDataExportsError(error, "INVALID_PAGE")) {
            return recordFailure(run, "INVALID_PAGE", true);
          }
          // The same rows render the same bytes, but the worker can retry with a smaller limit,
          // so an oversized page spends an attempt rather than failing the run outright.
          if (isDataExportsError(error, "PAGE_TOO_LARGE")) {
            return recordFailure(run, "PAGE_TOO_LARGE", false);
          }
          throw error;
        }

        // Recheck: access may have been revoked while the page was being read.
        await authorize(run.actorId, "advance", run.id, run.generation);
        const appended = await store.append(run, rendered, await now(store));
        if (appended.status === "stale") return { status: "lease_lost" };
        return { status: rendered.next === null ? "done" : "more" };
      },

      async cancel(input) {
        const access = parseAccess(input);
        const at = await now(store);
        const run = await findAuthorizedRun(access, "cancel", at);
        const cancelled = await store.cancel(run, at);
        if (cancelled.status === "stale") throw notFound();
        return { status: "cancelled" };
      },

      download,

      async downloadStream(access) {
        const iterator = await download(access);
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            const next = await iterator.next();
            if (next.done) controller.close();
            else controller.enqueue(next.value);
          },
          async cancel() {
            await iterator.return(undefined);
          },
        });
      },

      purgeExpired(purgeOptions) {
        return purge(store, tenantId, purgeOptions);
      },
    };
  }

  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return client(tenantId, options.store);
    },
    purgeExpired(purgeOptions) {
      return purge(options.store, null, purgeOptions);
    },
  };
}
