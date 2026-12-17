import { assertId, decodeCursor, encodeCursor } from "@makerkit/stack-kit";
import type { Clock, JsonObject } from "@makerkit/stack-kit";
import { isSqlFragment, sqlSession } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, SqlFragment } from "@makerkit/stack-kit/sql";
import { BulkOperationsError, invalidId, invalidInput, RefuseItem } from "./errors.ts";
import { assertCount, executeBatch } from "./runner.ts";
import { savepoint } from "./savepoint.ts";
import type {
  BatchResult,
  BatchStore,
  Candidate,
  Decision,
  ItemOutcome,
  Run,
  StopCode,
} from "./runner.ts";

/** Identifies one run inside a tenant. */
export interface RunScope {
  readonly tenantId: string;
  readonly runId: string;
}

/** How candidates are frozen and when execution starts. */
export type SelectionMode = "queue" | "preview";

/** A run as the store creates it. */
export interface NewRun extends RunScope {
  readonly actorId: string;
  readonly action: string;
  readonly version: string;
  readonly mode: SelectionMode;
  readonly selection: SqlFragment;
  readonly maxItems: number;
  /** `null` uses the database clock. */
  readonly now: Date | null;
}

/** The run state confirmation needs. */
export interface StoredRun {
  readonly actorId: string;
  readonly mode: SelectionMode;
  readonly status: Run["status"];
}

/** Aggregate state of a run. */
export interface RunReport {
  readonly runId: string;
  readonly action: string;
  readonly version: string;
  readonly actorId: string;
  readonly mode: SelectionMode;
  readonly status: Run["status"];
  /** Why a `stopped` run stopped. */
  readonly code: StopCode | null;
  readonly done: number;
  readonly total: number;
  readonly remaining: number;
  readonly changed: number;
  readonly unchanged: number;
  readonly refused: number;
  readonly stale: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One item of a run. `outcome` is `null` until a batch settles it. */
export interface ItemRow<Code extends string = string> extends Candidate {
  readonly outcome: ItemOutcome | null;
  readonly code: Code | null;
}

/**
 * Persistence port of the service. `postgresBulkOperationsStore` from
 * `@makerkit/bulk-operations/postgres` implements it.
 */
export interface BulkOperationsStore {
  /** The executor this store runs on: the root executor, or a transaction after `inTransaction`. */
  readonly executor: SqlExecutor;
  /** Whether the store is bound to a host transaction. */
  readonly bound: boolean;
  inTransaction(tx: SqlExecutor): BulkOperationsStore;
  createRun(
    run: NewRun,
  ): Promise<
    { status: "created"; total: number } | { status: "already_exists" } | { status: "too_many" }
  >;
  /** Locks the run until the transaction ends. */
  lockRun(scope: RunScope): Promise<StoredRun | null>;
  markRunning(scope: RunScope, now: Date | null): Promise<void>;
  batchStore(scope: RunScope, now: Date | null): BatchStore<SqlExecutor>;
  report(scope: RunScope): Promise<RunReport | null>;
  items(scope: RunScope, after: string | null, limit: number): Promise<ItemRow[]>;
}

/** A host action applied to each item of a run. */
export interface BulkAction<Code extends string = string> {
  /** Stable action key stored with the run. */
  readonly key: string;
  /** Revision stored with the run; a run only executes with the same revision. */
  readonly version: string;
  /**
   * Rechecks, inside each batch transaction, that the starter may still run this action.
   * Share locks with the code that revokes the permission.
   */
  authorize(input: {
    readonly tx: SqlExecutor;
    readonly tenantId: string;
    readonly runId: string;
    readonly actor: string;
  }): Promise<boolean>;
  /** Optional bulk preload of a batch's records before any item runs. */
  prepareItems?(input: {
    readonly tx: SqlExecutor;
    readonly tenantId: string;
    readonly runId: string;
    readonly items: readonly Candidate[];
  }): Promise<void>;
  /**
   * Applies the action to one record inside its own savepoint. Return a non-change outcome to
   * roll the savepoint back, or call `refuse(code)` to settle the item as `refused` with that
   * code. Any other error aborts the batch.
   */
  mutate(input: {
    readonly tx: SqlExecutor;
    readonly tenantId: string;
    readonly runId: string;
    readonly item: Candidate;
    readonly refuse: (code: Code) => never;
  }): Promise<ItemOutcome>;
}

/** What `enqueue` is asked to deliver. Use the tuple as the delivery identity. */
export interface Delivery extends RunScope {
  /** The checkpoint; the consumer passes it to `batch` as `expectedDone`. */
  readonly done: number;
  /** The transaction that created the run or settled the batch. Enqueue in it. */
  readonly tx: SqlExecutor;
}

/** Options for {@link createBulkOperations}. */
export interface BulkOperationsOptions<Code extends string = string> {
  readonly store: BulkOperationsStore;
  /** Returns the action for a stored key and revision, or `undefined` when it is retired. */
  resolveAction(key: string, version: string): BulkAction<Code> | undefined;
  /** Durably enqueues the next delivery in the given transaction (an outbox insert). */
  enqueue(delivery: Delivery): Promise<unknown>;
  /** Timestamps of runs; defaults to the database clock. */
  readonly clock?: Clock;
}

/** A selection to freeze into a new run. */
export interface SnapshotInput {
  readonly runId: string;
  /** The authenticated actor starting the run. */
  readonly actorId: string;
  readonly action: string;
  readonly version: string;
  readonly mode: SelectionMode;
  /**
   * The candidate query, built with the `sql` tag from `@makerkit/stack-kit/sql`, so every
   * interpolated value is bound. It projects unique, non-null text `record_id` and nullable
   * text `expected_version`, and filters to the tenant. Trusted static text without values
   * can go through `unsafeRawSql`; never pass user input there.
   */
  readonly selection: SqlFragment;
  /** The cap; a larger selection throws `TOO_MANY_ITEMS` and creates nothing. */
  readonly maxItems: number;
}

/** Options of one batch. */
export interface BatchInput {
  readonly runId: string;
  /** The delivery's checkpoint. */
  readonly expectedDone: number;
  readonly batchSize: number;
  /** Return `false` to stop starting items, for example when the deadline is near. */
  readonly canWork?: () => boolean;
}

/** A page of items. */
export interface ItemPage<Code extends string = string> {
  readonly items: readonly ItemRow<Code>[];
  readonly nextCursor: string | null;
}

/** The tenant-scoped client returned by {@link BulkOperationsService.forTenant}. */
export interface BulkOperationsClient<Code extends string = string> {
  readonly tenantId: string;
  /**
   * Bind the executor from a host transaction callback. Each write runs in its own savepoint.
   * Wrappers must forward `[sqlSession]` and any native `savepoint` method.
   * Unbound writes open their own transaction.
   */
  inTransaction(tx: SqlExecutor): BulkOperationsClient<Code>;
  /**
   * Freezes the selection into a run. A `queue` run enqueues its first delivery in the same
   * transaction; a `preview` run waits for `confirm`. Reusing a run ID returns
   * `already_exists` and changes nothing. Authorize the actor before calling.
   */
  snapshot(
    input: SnapshotInput,
  ): Promise<{ status: "created"; total: number } | { status: "already_exists" }>;
  /**
   * Starts a preview run and enqueues its first delivery. Throws `NOT_FOUND`, or `FORBIDDEN`
   * when the actor did not start the run. Authorize the actor before calling.
   */
  confirm(input: {
    readonly runId: string;
    readonly actorId: string;
  }): Promise<{ status: "confirmed" | "already_confirmed" }>;
  /** Runs one batch at the delivery's checkpoint. */
  batch(input: BatchInput): Promise<BatchResult<Code>>;
  /** Aggregate outcomes. Throws `NOT_FOUND`. */
  report(input: { readonly runId: string }): Promise<RunReport>;
  /** Items in record ID order. `limit` is 1 to 1000, default 100. */
  items(input: {
    readonly runId: string;
    readonly limit?: number;
    readonly cursor?: string | null;
  }): Promise<ItemPage<Code>>;
}

/** The tenant-agnostic service returned by {@link createBulkOperations}. */
export interface BulkOperationsService<Code extends string = string> {
  forTenant(tenantId: string): BulkOperationsClient<Code>;
}

const maxPageSize = 1000;
const defaultPageSize = 100;
function assertObject(value: unknown, path: string): asserts value is object {
  if (typeof value !== "object" || value === null) throw invalidInput(path, "not_object");
}

function isItemCursor(position: JsonObject): position is { after: string } {
  return typeof position["after"] === "string";
}

// Savepoints share one stack per connection. Serialize the entire joined write,
// including its rollback, before allowing another operation to touch that session.
// Read the identity without SQL because the session can be awaiting a rollback.
const sessionQueues = new WeakMap<object, Promise<unknown>>();

// Queueing a write from a host callback behind its own operation would deadlock.
const handedOut = new WeakSet<SqlExecutor>();

/**
 * The executor's session identity, or undefined when it has none usable as a queue key. Only
 * an object (or function) is accepted: null would fall back to queueing per executor object,
 * and a primitive cannot key the queue.
 */
function identityOf(executor: SqlExecutor): object | undefined {
  const identity: unknown = executor[sqlSession];
  return (typeof identity === "object" && identity !== null) || typeof identity === "function"
    ? identity
    : undefined;
}

/** Runs `work` once every write queued before it on the same session has settled. */
async function onSession<T>(session: object, work: () => Promise<T>): Promise<T> {
  const previous = sessionQueues.get(session) ?? Promise.resolve();
  // The previous write's failure belongs to its own caller.
  // `then` defers `work`, so the entry is registered before any of it runs.
  const running = previous.then(work, work);
  sessionQueues.set(session, running);
  try {
    return await running;
  } finally {
    if (sessionQueues.get(session) === running) sessionQueues.delete(session);
  }
}

/**
 * Keep callbacks and their own savepoints on this session. Mark the executors passed to
 * them so a nested bulk write can fail immediately without blocking concurrent callers.
 */
function handOut(executor: SqlExecutor, session: object, handed: SqlExecutor[]): SqlExecutor {
  const savepoint = executor.savepoint?.bind(executor);
  const forwarded: SqlExecutor = {
    [sqlSession]: session,
    query: (text, params) => executor.query(text, params),
    ...(savepoint
      ? { savepoint: (work) => savepoint((inner) => work(handOut(inner, session, handed))) }
      : {}),
  };
  handedOut.add(forwarded);
  handed.push(forwarded);
  return forwarded;
}

/**
 * Creates the bulk operations service. Call `forTenant` with the tenant from the authenticated
 * server context.
 *
 * @typeParam Code The refusal codes actions may record, for typed `refuse(code)` and reports.
 */
export function createBulkOperations<const Code extends string = string>(
  options: BulkOperationsOptions<Code>,
): BulkOperationsService<Code> {
  const now = () => options.clock?.now() ?? null;

  function refuse(code: Code): never {
    throw new RefuseItem(code);
  }

  function client(tenantId: string, store: BulkOperationsStore): BulkOperationsClient<Code> {
    type Write = {
      store: BulkOperationsStore;
      expose: (executor: SqlExecutor) => SqlExecutor;
      enqueue: (runId: string, done: number) => Promise<unknown>;
    };

    async function write<T>(work: (operation: Write) => Promise<T>): Promise<T> {
      async function run(tx: BulkOperationsStore, session: object) {
        const handed: SqlExecutor[] = [];
        const expose = (executor: SqlExecutor) => handOut(executor, session, handed);
        try {
          return await work({
            store: tx,
            expose,
            enqueue: (runId, done) =>
              options.enqueue({ tenantId, runId, done, tx: expose(tx.executor) }),
          });
        } finally {
          for (const executor of handed) handedOut.delete(executor);
        }
      }

      const executor = store.executor;
      if (!store.bound) {
        if (!executor.transaction) {
          throw new BulkOperationsError(
            "TRANSACTION_REQUIRED",
            "Bind a transaction with inTransaction(tx) or pass an executor with transaction().",
          );
        }
        return executor.transaction((tx) => {
          const session = identityOf(tx) ?? tx;
          return onSession(session, () => run(store.inTransaction(tx), session));
        });
      }

      if (handedOut.has(executor)) {
        throw new BulkOperationsError(
          "NESTED_BATCH",
          "A bulk write cannot start inside another bulk operation on the same transaction.",
        );
      }
      const session = identityOf(executor);
      if (!session) {
        throw new BulkOperationsError(
          "UNIDENTIFIED_SESSION",
          "Bind writes to an executor that names its session with [sqlSession].",
        );
      }
      // A host may catch an error and commit its other work. Roll back the whole
      // operation, including any successful items and the delivery, before rethrowing.
      return onSession(session, () =>
        savepoint(executor, (inner) => run(store.inTransaction(inner), session)),
      );
    }

    async function decide(
      run: Run,
      runId: string,
      operation: Write,
    ): Promise<Decision<SqlExecutor>> {
      const action = options.resolveAction(run.action, run.version);
      if (action?.key !== run.action || action.version !== run.version) {
        return { status: "stopped", code: "action_unavailable" };
      }
      const hostTx = operation.expose(operation.store.executor);
      const allowed = await action.authorize({ tx: hostTx, tenantId, runId, actor: run.actorId });
      if (!allowed) return { status: "stopped", code: "permission_revoked" };
      return {
        status: "ready",
        ...(action.prepareItems
          ? {
              prepareItems: async (items: readonly Candidate[]) =>
                action.prepareItems?.({ tx: hostTx, tenantId, runId, items }),
            }
          : {}),
        mutate: (itemTx: SqlExecutor, item: Candidate) =>
          action.mutate({ tx: operation.expose(itemTx), tenantId, runId, item, refuse }),
      };
    }

    return {
      tenantId,

      inTransaction(tx) {
        return client(tenantId, store.inTransaction(tx));
      },

      async snapshot(input) {
        assertObject(input, "input");
        assertId(input.runId, "runId", invalidId);
        assertId(input.actorId, "actorId", invalidId);
        assertId(input.action, "action", invalidId);
        assertId(input.version, "version", invalidId);
        if (input.mode !== "queue" && input.mode !== "preview") {
          throw invalidInput("mode", "unknown");
        }
        if (!isSqlFragment(input.selection)) throw invalidInput("selection", "not_sql_fragment");
        assertCount(input.maxItems, "maxItems");

        return write(async ({ store: tx, enqueue }) => {
          const created = await tx.createRun({
            tenantId,
            runId: input.runId,
            actorId: input.actorId,
            action: input.action,
            version: input.version,
            mode: input.mode,
            selection: input.selection,
            maxItems: input.maxItems,
            now: now(),
          });
          if (created.status === "too_many") {
            throw new BulkOperationsError(
              "TOO_MANY_ITEMS",
              "The selection exceeds maxItems; nothing was created.",
              { details: { maxItems: input.maxItems } },
            );
          }
          if (created.status === "created" && input.mode === "queue") {
            await enqueue(input.runId, 0);
          }
          return created;
        });
      },

      async confirm(input) {
        assertObject(input, "input");
        assertId(input.runId, "runId", invalidId);
        assertId(input.actorId, "actorId", invalidId);
        return write(async ({ store: tx, enqueue }) => {
          const scope = { tenantId, runId: input.runId };
          const run = await tx.lockRun(scope);
          if (!run) throw new BulkOperationsError("NOT_FOUND", "Bulk run not found.");
          if (run.actorId !== input.actorId) {
            throw new BulkOperationsError(
              "FORBIDDEN",
              "Only the actor who started the run may confirm it.",
            );
          }
          if (run.status !== "preview") return { status: "already_confirmed" };
          await tx.markRunning(scope, now());
          await enqueue(input.runId, 0);
          return { status: "confirmed" };
        });
      },

      async batch(input) {
        assertObject(input, "input");
        assertId(input.runId, "runId", invalidId);
        const scope = { tenantId, runId: input.runId };
        return write(async (operation) => {
          return (await executeBatch<SqlExecutor>({
            store: operation.store.batchStore(scope, now()),
            batchSize: input.batchSize,
            expectedDone: input.expectedDone,
            ...(input.canWork ? { canWork: input.canWork } : {}),
            enqueue: (done) => operation.enqueue(scope.runId, done),
            prepare: (run) => decide(run, scope.runId, operation),
          })) as BatchResult<Code>;
        });
      },

      async report(input) {
        assertObject(input, "input");
        assertId(input.runId, "runId", invalidId);
        const report = await store.report({ tenantId, runId: input.runId });
        if (!report) throw new BulkOperationsError("NOT_FOUND", "Bulk run not found.");
        return report;
      },

      async items(input) {
        assertObject(input, "input");
        assertId(input.runId, "runId", invalidId);
        const limit = input.limit ?? defaultPageSize;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxPageSize) {
          throw invalidInput("limit", "out_of_range");
        }
        let after: string | null = null;
        if (input.cursor !== undefined && input.cursor !== null) {
          const position = decodeCursor(input.cursor, isItemCursor);
          if (!position) throw invalidInput("cursor", "malformed");
          after = position.after;
        }
        const rows = (await store.items(
          { tenantId, runId: input.runId },
          after,
          limit,
        )) as ItemRow<Code>[];
        const last = rows.at(-1);
        return {
          items: rows,
          nextCursor: rows.length === limit && last ? encodeCursor({ after: last.recordId }) : null,
        };
      },
    };
  }

  return {
    forTenant(tenantId) {
      assertId(tenantId, "tenantId", invalidId);
      return client(tenantId, options.store);
    },
  };
}
