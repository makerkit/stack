import { assertId, decodeCursor, encodeCursor, isStackError } from "@makerkit/stack-kit";
import type { JsonObject } from "@makerkit/stack-kit";
import { assertReadCommitted, sqlSession } from "@makerkit/stack-kit/sql";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { assertDefinition, definitionIdentity } from "./definition.ts";
import { ImportsError, invalidId, invalidInput, rethrowIsolation } from "./errors.ts";
import { isCount, requireCount } from "./progress.ts";
import { commitRow, planRow } from "./rows.ts";
import { noOutcomes, runStore } from "./run-store.ts";
import type {
  OutcomeCounts,
  Receipt,
  RunKey,
  RunSnapshot,
  RunStore,
  StoredRow,
  Tables,
} from "./run-store.ts";
import { stageFiles } from "./stage.ts";
import { tablesOf } from "./store.ts";
import type { ImportsStore } from "./store.ts";
import type {
  AuthorizationDecision,
  BatchDiagnostic,
  BatchResult,
  CsvSource,
  EntityName,
  ImportDefinition,
  ImportActor,
  ImportHost,
  ImportOperation,
  ImportReport,
  PageInput,
  PreviewCounts,
  ReportPage,
  RowPage,
  RowReceipt,
} from "./types.ts";

/** Options for {@link createImports}. */
export interface ImportsOptions<D extends ImportDefinition> {
  /** From `postgresImportsStore(executor, { schema })` in `@makerkit/imports/postgres`. */
  store: ImportsStore;
  /** The vocabulary, preferably built with `defineImport`. */
  definition: D;
  /** Authorization and the host's record reads and writes. */
  host: ImportHost<NoInfer<D>>;
}

/** The tenant-agnostic import engine returned by {@link createImports}. */
export interface ImportsService<D extends ImportDefinition = ImportDefinition> {
  /**
   * The client for one tenant and actor. Take both from authenticated server context, never
   * from request input: `authorize` receives them as `actor`.
   */
  forTenant(tenantId: string, actor: { actorId: string }): ImportsClient<D>;
}

/** Import operations for one tenant. Each call runs in one transaction. */
export interface ImportsClient<D extends ImportDefinition = ImportDefinition> {
  /**
   * The same client bound to a host transaction: pass the transaction-bound executor from
   * inside the host's `transaction` callback. Wrappers must forward `[sqlSession]`.
   * Await each call before starting another on this session. Overlapping calls throw
   * `TRANSACTION_BUSY`.
   */
  inTransaction(tx: SqlExecutor): ImportsClient<D>;
  /** Parses and stores the CSV sources of a new run. Nothing is written to host records. */
  stage(runId: string, sources: readonly CsvSource<EntityName<D>>[]): Promise<{ rows: number }>;
  /** Plans every row once and returns the predicted actions; later calls only count. */
  preview(runId: string): Promise<PreviewCounts>;
  /** Commits the next `size` rows (1–1000) after `checkpoint`. */
  runBatch(input: { runId: string; checkpoint: number; size: number }): Promise<BatchResult>;
  report(runId: string): Promise<ImportReport>;
  /** Compares the durable summary with the raw receipts in one MVCC snapshot. */
  reconcile(runId: string): Promise<{ status: "reconciled" | "drifted" }>;
  /** A page of receipts and the report from one snapshot, skipping an unchanged report. */
  reportPage(input: PageInput & { ifReportVersion?: never }): Promise<ReportPage<ImportReport>>;
  reportPage(input: PageInput & { ifReportVersion?: string }): Promise<ReportPage>;
  rows(input: PageInput): Promise<RowPage>;
  /** The receipt of one CSV record, or `null` when the run has none. */
  row(input: { runId: string; file: string; row: number }): Promise<RowReceipt | null>;
}

const previewPageSize = 250;
const defaultPageLimit = 100;
const maxPageSize = 1000;

function requireSize(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw invalidInput(path, "not_integer");
  }
  if (value < 1 || value > maxPageSize) throw invalidInput(path, "out_of_range");
  return value;
}

type Position = JsonObject & { after: number };

function isPosition(position: JsonObject): position is Position {
  return isCount(position["after"]);
}

function readPage(input: PageInput) {
  const limit = input.limit === undefined ? defaultPageLimit : requireSize(input.limit, "limit");
  if (input.cursor === undefined || input.cursor === null) return { after: 0, limit };
  const position = decodeCursor(input.cursor, isPosition);
  if (!position) throw invalidInput("cursor", "malformed");
  return { after: position.after, limit };
}

/** Reads one row more than the page, to tell whether another page follows. */
function toPage(receipts: readonly Receipt[], limit: number): RowPage {
  const items = receipts.slice(0, limit).map(publicRow);
  const last = items.at(-1);
  const nextCursor = receipts.length > limit && last ? encodeCursor({ after: last.ordinal }) : null;
  return { items, nextCursor };
}

function publicRow(row: Receipt): RowReceipt {
  return {
    ordinal: row.ordinal,
    source: { file: row.file, row: row.row },
    entity: row.entity,
    preview: row.verdict,
    result: row.result ?? { outcome: "pending" },
  };
}

function failureDiagnostic(state: RunSnapshot): BatchDiagnostic | null {
  if (state.status !== "failed") return null;
  const source =
    state.failed_file !== null && state.failed_row !== null
      ? { file: state.failed_file, row: state.failed_row }
      : null;
  return { code: "BATCH_ROLLED_BACK", source };
}

function readReport(state: RunSnapshot): ImportReport {
  const { created, updated, unchanged, rejected } = state;
  const pending = state.source_count - state.checkpoint;
  const accounted = created + updated + unchanged + rejected + pending;
  return {
    status: state.status,
    checkpoint: state.checkpoint,
    attempts: state.attempts,
    diagnostic: failureDiagnostic(state),
    source: state.source_count,
    reconciles: state.source_count === accounted,
    counts: { created, updated, unchanged, rejected, pending },
  };
}

/** Changes whenever the report would, so a caller holding this version can skip rereading it. */
function reportVersion(run: RunKey, state: RunSnapshot) {
  return JSON.stringify([
    run.tenantId,
    run.runId,
    state.status,
    state.checkpoint,
    state.attempts,
    state.source_count,
  ]);
}

/** Keep the enclosing transaction usable even when the caller catches a failed write. */
async function inSavepoint<Result>(tx: SqlExecutor, work: (tx: SqlExecutor) => Promise<Result>) {
  if (tx.savepoint) return tx.savepoint(work);
  await tx.query("savepoint imports_operation", []);
  let result: Result;
  try {
    result = await work(tx);
  } catch (error) {
    await tx.query("rollback to savepoint imports_operation", []);
    await tx.query("release savepoint imports_operation", []);
    throw error;
  }
  await tx.query("release savepoint imports_operation", []);
  return result;
}

/**
 * Creates the import engine.
 *
 * @throws `ImportsError` `DEFINITION_INVALID` for a malformed definition, and `StackError`
 *   `INVALID_SCHEMA` for a malformed store schema.
 */
export function createImports<const D extends ImportDefinition>(
  options: ImportsOptions<D>,
): ImportsService<D> {
  const definition: ImportDefinition = structuredClone(options.definition);
  assertDefinition(definition);
  const identity = definitionIdentity(definition);
  const tables = tablesOf(options.store);
  const executor = options.store.executor;
  // Host callbacks are typed per entity for the host's benefit; the engine handles any row.
  const host = options.host as unknown as ImportHost;

  return {
    forTenant(tenantId, actor) {
      assertId(tenantId, "tenantId", invalidId);
      // Copied, so a caller cannot change who the client acts as after it was created.
      const actorId: unknown = (actor as { actorId?: unknown } | undefined)?.actorId;
      assertId(actorId, "actorId", invalidId);
      return tenantClient({
        tenantId,
        actor: { tenantId, actorId },
        definition,
        identity,
        tables,
        host,
        bound: null,
        executor,
      });
    },
  };
}

type Engine = {
  tenantId: string;
  actor: ImportActor;
  definition: ImportDefinition;
  identity: string;
  tables: Tables;
  host: ImportHost;
  executor: ImportsStore["executor"];
  bound: SqlExecutor | null;
};

/** Denial reasons are short codes, as Forms requires of issue reasons. */
const reasonPattern = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The host's reason, kept only when it is a short code. Anything else (free text, an object,
 * a value that could carry personal data or a secret) is recorded as `null`, because the
 * cause's details reach server logs.
 */
function denialReason(decision: AuthorizationDecision): string | null {
  if (typeof decision !== "object" || decision === null) return null;
  const reason: unknown = decision.reason;
  return typeof reason === "string" && reasonPattern.test(reason) ? reason : null;
}

/**
 * The error for a denied operation. Operations on an existing run read as `RUN_NOT_FOUND`, so
 * callers cannot enumerate runs; `stage` creates the run, so it reads as `FORBIDDEN`. The
 * cause keeps the operation and the host's reason for server logs; `toJSON` omits it.
 */
function denied(operation: ImportOperation, decision: AuthorizationDecision): ImportsError {
  const reason = denialReason(decision);
  const cause = new ImportsError("FORBIDDEN", "The authorize hook denied access.", {
    details: { operation, reason },
  });
  return operation === "stage"
    ? new ImportsError("FORBIDDEN", "The authorize hook denied access.", { cause })
    : new ImportsError("RUN_NOT_FOUND", "Import run not found.", { cause });
}

// Savepoints belong to the session. Another client's successful write on that session
// would also be undone by a rollback, even if it targeted an unrelated run.
const activeSessions = new WeakSet<object>();

function tenantClient<D extends ImportDefinition>(engine: Engine): ImportsClient<D> {
  const { tenantId, definition, identity, tables, host } = engine;

  /** Opens a transaction, authorizes the operation, then hands over the run's store. */
  async function withAuthorizedRun<Result>(
    runId: string,
    operation: ImportOperation,
    work: (store: RunStore, tx: SqlExecutor, run: RunKey) => Promise<Result>,
  ) {
    assertId(runId, "runId", invalidId);
    const run = { tenantId, runId };
    const authorized = async (tx: SqlExecutor) => {
      const decision = await host.authorize({ actor: engine.actor, operation, runId, tx });
      if (decision !== true) throw denied(operation, decision);
      return work(runStore(tx, tables, run), tx, run);
    };

    async function execute(tx: SqlExecutor) {
      const session = tx[sqlSession] ?? tx;
      if (activeSessions.has(session)) {
        throw new ImportsError(
          "TRANSACTION_BUSY",
          "Await each Imports operation before starting another in the same transaction.",
        );
      }
      activeSessions.add(session);
      try {
        if (engine.bound && operation !== "read") return await inSavepoint(tx, authorized);
        return await authorized(tx);
      } finally {
        activeSessions.delete(session);
      }
    }
    return engine.bound ? execute(engine.bound) : engine.executor.transaction(execute);
  }

  function assertDefinitionUnchanged(stored: string) {
    if (stored !== identity) {
      throw new ImportsError(
        "DEFINITION_CHANGED",
        "The import definition changed since the run was staged. Stage and preview a new run.",
      );
    }
  }

  async function planStagedRows(tx: SqlExecutor, run: RunKey, store: RunStore) {
    let cursor = 0;
    for (;;) {
      const rows = await store.page(cursor, previewPageSize);
      if (!rows.length) return;
      for (const row of rows) {
        const plan = await planRow({ tx, run, store, row, host });
        await store.preview(row.ordinal, plan);
        cursor = row.ordinal;
      }
    }
  }

  async function commitBatch(tx: SqlExecutor, run: RunKey, batch: readonly StoredRow[]) {
    const counts: OutcomeCounts = noOutcomes();
    let attempted: StoredRow | undefined;
    try {
      await inSavepoint(tx, async (savepoint) => {
        const store = runStore(savepoint, tables, run);
        for (const row of batch) {
          attempted = row;
          const result = await commitRow({ tx: savepoint, run, store, row, host });
          await store.finishRow(row.ordinal, result);
          counts[result.outcome]++;
        }
      });
    } catch (error) {
      // A broken session cannot record the failure; let the transaction fail instead.
      if (isStackError(error, "DATABASE_ERROR")) throw error;
      return { ok: false, failed: attempted } as const;
    }
    return { ok: true, counts } as const;
  }

  async function reportPage(input: PageInput & { ifReportVersion?: string }) {
    const { after, limit } = readPage(input);
    return withAuthorizedRun(input.runId, "read", async (store, _tx, run) => {
      // Run state and receipts use the same statement snapshot without blocking writers.
      const state = await store.snapshot(after, limit + 1);
      const version = reportVersion(run, state);
      const report = input.ifReportVersion === version ? null : readReport(state);
      return { ...toPage(state.receipts, limit), version, report };
    });
  }

  return {
    inTransaction(tx) {
      if (typeof tx.transaction === "function") throw invalidInput("tx", "not_a_transaction");
      const session = tx[sqlSession];
      if (session == null || (typeof session !== "object" && typeof session !== "function")) {
        throw new ImportsError(
          "UNIDENTIFIED_SESSION",
          "Pass a transaction executor that identifies its session with [sqlSession].",
        );
      }
      return tenantClient({ ...engine, bound: tx });
    },

    async stage(runId, sources) {
      return withAuthorizedRun(runId, "stage", async (store) => {
        await store.create(identity);
        const staged = await stageFiles(store, definition, sources);
        await store.setSourceCount(staged.rows);
        return staged;
      });
    },

    async preview(runId) {
      return withAuthorizedRun(runId, "preview", async (store, tx, run) => {
        const state = await store.run(true);
        assertDefinitionUnchanged(state.definition);

        if (state.status === "staged") {
          await planStagedRows(tx, run, store);
          await store.advance("ready", 0, 0);
        }

        const counts = { create: 0, update: 0, unchanged: 0, rejected: 0 };
        for (const item of await store.predictions()) counts[item.action] = item.count;
        return counts;
      });
    },

    async runBatch(input) {
      const checkpoint = requireCount(input.checkpoint, "checkpoint");
      const size = requireSize(input.size, "size");
      return withAuthorizedRun(input.runId, "commit", async (store, tx, run) => {
        // The tenant lock below only orders writers if each statement sees the latest commit.
        await assertReadCommitted(tx).catch(rethrowIsolation);
        const state = await store.run(true);
        if (state.status === "complete") {
          return { status: "complete", checkpoint: state.checkpoint } as const;
        }
        if (state.checkpoint !== checkpoint) {
          return { status: "stale", current: state.checkpoint } as const;
        }
        assertDefinitionUnchanged(state.definition);
        if (state.status === "staged") {
          throw new ImportsError("PREVIEW_REQUIRED", "Preview the run before applying it.");
        }

        // A reader or preview on this run must not hold up workers on other runs.
        await store.lockTenant();
        // One extra row tells whether anything remains after this batch.
        const rows = await store.page(checkpoint, size + 1);
        const batch = rows.slice(0, size);
        const attempts = state.attempts + 1;
        const committed = await commitBatch(tx, run, batch);
        if (!committed.ok) {
          const failed = committed.failed;
          await store.advance("failed", checkpoint, attempts, failed?.ordinal ?? null);
          const source = failed ? { file: failed.file, row: failed.row } : null;
          return {
            status: "failed",
            checkpoint,
            diagnostic: { code: "BATCH_ROLLED_BACK", source },
          } as const;
        }

        const nextCheckpoint = batch.at(-1)?.ordinal ?? checkpoint;
        const status = rows.length > size ? "running" : "complete";
        await store.advance(status, nextCheckpoint, attempts, null, committed.counts);
        return { status, checkpoint: nextCheckpoint } as const;
      });
    },

    async report(runId) {
      return withAuthorizedRun(runId, "read", async (store) => readReport(await store.snapshot()));
    },

    async reconcile(runId) {
      return withAuthorizedRun(runId, "read", async (store) => ({
        status: (await store.reconcile()) ? "reconciled" : "drifted",
      }));
    },

    reportPage: reportPage as ImportsClient<D>["reportPage"],

    async rows(input) {
      const { after, limit } = readPage(input);
      return withAuthorizedRun(input.runId, "read", async (store) => {
        const { receipts } = await store.snapshot(after, limit + 1);
        return toPage(receipts, limit);
      });
    },

    async row(input) {
      assertId(input.file, "file", invalidId);
      const row = requireCount(input.row, "row");
      return withAuthorizedRun(input.runId, "read", async (store) => {
        await store.run(false);
        const found = await store.bySource(input.file, row);
        return found ? publicRow(found) : null;
      });
    },
  };
}
