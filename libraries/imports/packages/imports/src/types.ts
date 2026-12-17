import type { SqlExecutor } from "@makerkit/stack-kit/sql";

/** Maps each value field the host receives to the CSV header it is read from. */
export type Columns = Readonly<Record<string, string>>;

/** A link from a row to its parent: the parent entity and the CSV column holding its key. */
export type LinkMapping<Entity extends string = string> = {
  readonly entity: Entity;
  readonly column: string;
};

/** How one entity's CSV files map to host records. */
export type EntityMapping = {
  readonly columns: Columns;
  /** The CSV header holding the row's external key, unique per entity in a run. */
  readonly externalKey: string;
  readonly links?: Readonly<Record<string, LinkMapping>>;
};

/** A versioned import vocabulary. Build it with `defineImport` to keep literal types. */
export type ImportDefinition = {
  /** Change it whenever the interpretation of rows changes. */
  readonly revision: string;
  readonly entities: Readonly<Record<string, EntityMapping>>;
};

/** The entity names a definition declares. */
export type EntityName<D extends ImportDefinition> = Extract<keyof D["entities"], string>;

type MappingOf<D extends ImportDefinition, E extends EntityName<D>> = D["entities"][E];

/** The `values` the host receives for a row of entity `E`: one string per declared column. */
export type RowValues<D extends ImportDefinition, E extends EntityName<D>> = {
  readonly [Field in keyof MappingOf<D, E>["columns"]]: string;
};

/** The link fields entity `E` declares. */
export type LinkField<D extends ImportDefinition, E extends EntityName<D>> =
  MappingOf<D, E> extends { readonly links?: infer Links }
    ? Extract<keyof NonNullable<Links>, string>
    : never;

/** A record's natural identity in the import: its entity and external key. */
export type Identity<D extends ImportDefinition = ImportDefinition> = {
  [E in EntityName<D>]: { readonly entity: E; readonly key: string };
}[EntityName<D>];

/** A host record at the revision the engine observed. */
export type RecordVersion = { readonly id: string; readonly revision: string };

/** A CSV record: the source file name and the 1-based record number, header included. */
export type SourceRow = { readonly file: string; readonly row: number };

/** Why the engine or the host rejected a row. Stable: hosts may branch on it. */
export type DiagnosticCode =
  /** The record has a different number of cells than the header. */
  | "COLUMN_COUNT"
  /** The external key cell is blank. */
  | "MISSING_EXTERNAL_KEY"
  /** The external key is longer than 256 characters. */
  | "EXTERNAL_KEY_TOO_LONG"
  /** Another row in the run has the same entity and key; every copy is rejected. */
  | "DUPLICATE_EXTERNAL_KEY"
  /** A link cell is blank. */
  | "MISSING_LINK_KEY"
  /** A link names a parent that is neither staged in the run nor found by the host. */
  | "UNRESOLVED_LINK"
  /** The parent staged in this run was rejected. */
  | "PARENT_REJECTED"
  /** The parent changed between preview and commit. */
  | "PARENT_CHANGED"
  /** The target record changed between preview and commit. */
  | "TARGET_CHANGED"
  /** The host's verdict at commit differs from the previewed one. */
  | "ACTION_CHANGED"
  /** The host's `inspect` rejected the row; `reason` holds the host's code. */
  | "HOST_REJECTED";

/** A rejected row's diagnostic. `field` names the value or link field at fault. */
export type Diagnostic =
  | { readonly code: Exclude<DiagnosticCode, "HOST_REJECTED">; readonly field?: string }
  | { readonly code: "HOST_REJECTED"; readonly reason: string; readonly field?: string };

/** Why a batch failed: a write threw, so the whole batch rolled back. */
export type BatchDiagnostic = {
  readonly code: "BATCH_ROLLED_BACK";
  /** The row whose host write failed, when known. */
  readonly source: SourceRow | null;
};

export type Action = "create" | "update" | "unchanged";

/** What the host's `inspect` decides for a row. `reason` is the host's own stable code. */
export type Verdict =
  | { readonly action: Action }
  | { readonly action: "rejected"; readonly reason: string; readonly field?: string };

/** The verdict recorded at preview. */
export type PreviewVerdict =
  | { readonly action: Action }
  | { readonly action: "rejected"; readonly diagnostic: Diagnostic };

/** A resolved parent: an existing record, or a parent staged in the same run. */
export type Link =
  | { readonly kind: "record"; readonly record: RecordVersion }
  | {
      readonly kind: "planned";
      readonly identity: Identity;
      readonly current: RecordVersion | null;
    };

export type Phase = "preview" | "commit";

/**
 * The operations the host authorizes: `stage` for `stage`, `preview` for `preview`, `commit`
 * for `runBatch`, and `read` for `report`, `reconcile`, `reportPage`, `rows` and `row`.
 */
export type ImportOperation = "stage" | "preview" | "commit" | "read";

/** The authenticated caller of a tenant's client, from the server context given to `forTenant`. */
export type ImportActor = { readonly tenantId: string; readonly actorId: string };

/**
 * The host's answer to `authorize`, the same shape Data Exports and Files use: `true` allows;
 * anything else denies. A `reason` matching `^[a-z][a-z0-9_]{0,63}$` is kept for server logs
 * on the error's cause; any other reason is recorded as `null`.
 */
export type AuthorizationDecision = boolean | { readonly allowed: false; readonly reason: string };

/** What the host's `authorize` receives: who asks, for which operation on which run. */
export type ImportAuthorization = {
  readonly actor: ImportActor;
  readonly operation: ImportOperation;
  readonly runId: string;
  /** The operation's transaction: read permissions on it so revocation serializes with writes. */
  readonly tx: SqlExecutor;
};

type RowContextFor<D extends ImportDefinition, E extends EntityName<D>> = {
  /** The executor of the engine's transaction. Run the host's reads and writes on it. */
  readonly tx: SqlExecutor;
  readonly tenantId: string;
  readonly entity: E;
  readonly identity: { readonly entity: E; readonly key: string };
  readonly source: SourceRow;
  readonly values: RowValues<D, E>;
  /** Every declared link, resolved: rows with an unresolved link never reach the host. */
  readonly links: Readonly<Record<LinkField<D, E>, Link>>;
  readonly current: RecordVersion | null;
  readonly phase: Phase;
};

/** A row as the host's `inspect` sees it. Narrow on `entity` to get typed `values` and `links`. */
export type RowContext<D extends ImportDefinition = ImportDefinition> = {
  [E in EntityName<D>]: RowContextFor<D, E>;
}[EntityName<D>];

/** A row as the host's `write` sees it. */
export type WriteContext<D extends ImportDefinition = ImportDefinition> = RowContext<D> & {
  readonly action: "create" | "update";
};

/** The callbacks through which the engine reads and writes the host's records. */
export type ImportHost<D extends ImportDefinition = ImportDefinition> = {
  /**
   * Return `true` to allow. A denial throws `RUN_NOT_FOUND` for an operation on a run, so
   * callers cannot enumerate runs, and `FORBIDDEN` for `stage`. An error the hook throws is
   * not a denial and propagates unchanged. Runs first in every operation's transaction.
   */
  authorize(input: ImportAuthorization): Promise<AuthorizationDecision>;
  /** Commit lookups must protect the observed target or parent revision until transaction end. */
  lookup(input: {
    tx: SqlExecutor;
    tenantId: string;
    identity: Identity<D>;
    phase: Phase;
  }): Promise<RecordVersion | null>;
  inspect(context: RowContext<D>): Promise<Verdict>;
  write(context: WriteContext<D>): Promise<RecordVersion>;
};

/** One CSV file of a staged run. */
export type CsvSource<Entity extends string = string> = {
  /** Unique within the run; reported back in row receipts. */
  readonly file: string;
  readonly entity: Entity;
  readonly bytes: AsyncIterable<Uint8Array>;
};

export type Outcome = "created" | "updated" | "unchanged" | "rejected";
export type RunStatus = "staged" | "ready" | "running" | "failed" | "complete";

/** A committed row's outcome. */
export type RowResult =
  | { readonly outcome: "created" | "updated" | "unchanged"; readonly target: RecordVersion }
  | { readonly outcome: "rejected"; readonly diagnostic: Diagnostic };

/** A row's receipt: its source, the previewed verdict and the committed result. */
export type RowReceipt = {
  readonly ordinal: number;
  readonly source: SourceRow;
  readonly entity: string;
  readonly preview: PreviewVerdict | null;
  readonly result: RowResult | { readonly outcome: "pending" };
};

/** Predicted actions, returned by `preview`. */
export type PreviewCounts = Readonly<Record<Action | "rejected", number>>;

/** The durable summary of a run. */
export type ImportReport = {
  readonly status: RunStatus;
  readonly checkpoint: number;
  readonly attempts: number;
  readonly diagnostic: BatchDiagnostic | null;
  readonly source: number;
  /** Whether the counts add up to the source rows. */
  readonly reconciles: boolean;
  readonly counts: Readonly<Record<Outcome | "pending", number>>;
};

/** The outcome of one `runBatch` call. */
export type BatchResult =
  /** Rows remain: call again with `checkpoint`. */
  | { readonly status: "running"; readonly checkpoint: number }
  /** Every row has a result. Repeating the call returns this again. */
  | { readonly status: "complete"; readonly checkpoint: number }
  /** A write threw and the batch rolled back. Retry with the same `checkpoint`. */
  | { readonly status: "failed"; readonly checkpoint: number; readonly diagnostic: BatchDiagnostic }
  /** Another worker moved the run: `current` is the committed checkpoint. */
  | { readonly status: "stale"; readonly current: number };

/** A page of `rows`. */
export type RowPage = {
  readonly items: RowReceipt[];
  /** Pass it back as `cursor` for the next page; `null` after the last row. */
  readonly nextCursor: string | null;
};

/** A page of receipts read in one snapshot with the run's report. */
export type ReportPage<Report extends ImportReport | null = ImportReport | null> = RowPage & {
  /** Changes whenever the report would; pass it as `ifReportVersion` to skip an unchanged report. */
  readonly version: string;
  readonly report: Report;
};

/** Paging input for `rows` and `reportPage`. `limit` is 1–1000 and defaults to 100. */
export type PageInput = {
  readonly runId: string;
  readonly limit?: number;
  readonly cursor?: string | null;
};
