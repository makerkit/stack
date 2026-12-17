import type { LibraryRef, LibraryRevision } from "./field-library.ts";
import type {
  ReviewStoreQuery,
  ReviewMeasure,
  ReviewRow,
  ReviewAggregate,
} from "./reviewer-query.ts";
import type { SubmissionFilters } from "./review.ts";
import type {
  CatalogFilter,
  CollectionWindow,
  EditableForm,
  FormSummary,
  RevisionCursor,
  RevisionSummary,
} from "./catalog.ts";
import type { CollectorSubmissionQuery, CollectorSubmissionSummary } from "./collector-list.ts";
import type { SubmissionExportProjection, SubmissionExportRow } from "./export.ts";
import type {
  EraseCollectorSubmissionsResult,
  EraseSubmissionBatchResult,
  SubmissionFunnel,
  SubmissionFunnelInput,
  SubmissionQuery,
  SubmissionSummary,
} from "./review.ts";
import type {
  CheckpointAnswers,
  ContextValues,
  Definition,
  PrivateScores,
} from "@makerkit/forms-core";
import type {
  Acceptance,
  DraftRef,
  SubmissionCheckpoint,
  SubmissionLineage,
  EditableRef,
  PolicyRef,
  PublishedForm,
  PublishedRef,
  Receipt,
  ReviewSubmission,
  Submission,
} from "./types.ts";

export type FormRecord = EditableForm;

export interface RevisionRecord extends PublishedForm {
  readonly policy: PolicyRef | null;
}

export interface PublicationRecord extends RevisionRecord {
  readonly previousAcceptance: Acceptance;
  readonly closedEarlierRevisions?: boolean;
}

export interface SubmissionRecord extends Submission {
  readonly context?: ContextValues;
}

export function respondentSubmission(record: SubmissionRecord): Submission {
  return {
    ref: record.ref,
    form: record.form,
    status: record.status,
    ...(record.superseded && { superseded: true }),
    ...(record.migratedFromId && { migratedFromId: record.migratedFromId }),
    answers: record.answers,
    ...(record.amendsSubmissionId !== undefined && {
      amendsSubmissionId: record.amendsSubmissionId,
    }),
    ...(record.outcomeId !== undefined && { outcomeId: record.outcomeId }),
  };
}

export interface WriteScope {
  readonly tenantId: string;
  readonly collectorId: string;
}

export interface ReceiptRecord {
  readonly fingerprint: string;
  readonly receipt: Omit<Receipt, "replayed">;
}

export interface FormsSession<Tx> {
  readonly tx: Tx;
  appendLibraryRevision?(tenantId: string, revision: LibraryRevision): Promise<boolean>;
  readLibraryRevision?(
    tenantId: string,
    key: string,
    version?: number,
  ): Promise<LibraryRevision | null>;
  listLibraryEntries?(
    tenantId: string,
    after: string | null,
    limit: number,
  ): Promise<readonly LibraryRef[]>;
  resolveLibraryPins?(
    tenantId: string,
    pins: readonly LibraryRef[],
  ): Promise<readonly LibraryRevision[]>;
  createForm(
    tenantId: string,
    id: string,
    key: string,
    definition: Definition,
    policy: PolicyRef | null,
  ): Promise<boolean>;
  readForm(tenantId: string, id: string, lock: boolean): Promise<FormRecord | null>;
  linkDraftMigration?(scope: WriteScope, from: DraftRef, to: string): Promise<boolean>;
  purgeArchivedForm?(
    tenantId: string,
    ref: EditableRef,
    limit: number,
  ): Promise<EraseSubmissionBatchResult>;
  renameForm?(tenantId: string, form: EditableRef, key: string): Promise<boolean>;
  setArchived?(tenantId: string, form: EditableRef, archived: boolean): Promise<boolean>;
  setCollectionWindow?(
    tenantId: string,
    form: PublishedRef,
    window: CollectionWindow,
  ): Promise<boolean>;
  searchForms?(
    tenantId: string,
    after: string | null,
    limit: number,
    filter: CatalogFilter,
  ): Promise<readonly FormSummary[]>;
  listForms(tenantId: string, after: string | null, limit: number): Promise<readonly FormSummary[]>;
  updateForm(tenantId: string, ref: EditableRef, definition: Definition): Promise<boolean>;
  /** Update the definition and replace or clear its policy in one version-checked write. */
  updateFormWithPolicy?(
    tenantId: string,
    ref: EditableRef,
    definition: Definition,
    policy: PolicyRef | null,
  ): Promise<boolean>;
  publish(
    tenantId: string,
    ref: PublishedRef,
    form: FormRecord,
    definition: Definition,
    previousAcceptance: Acceptance,
  ): Promise<void>;
  /** Close existing collections and publish their replacement within the same transaction. */
  publishClosingEarlier?(
    tenantId: string,
    ref: PublishedRef,
    form: FormRecord,
    definition: Definition,
  ): Promise<void>;
  readPublication(tenantId: string, form: EditableRef): Promise<PublicationRecord | null>;
  listRevisions(
    tenantId: string,
    formId: string,
    after: RevisionCursor | null,
    limit: number,
  ): Promise<readonly RevisionSummary[]>;
  getPublished(tenantId: string, key: string): Promise<RevisionRecord | null>;
  readRevision(tenantId: string, ref: PublishedRef, lock: boolean): Promise<RevisionRecord | null>;
  setAcceptance(tenantId: string, ref: PublishedRef, acceptance: Acceptance): Promise<boolean>;
  lockRequest(scope: WriteScope, key: string): Promise<void>;
  /** Compare against the same storage clock used to expire receipts. */
  checkSubmissionDeadline?(
    expiresAt: number,
    receiptSeconds: number,
  ): Promise<"active" | "expired" | "too_far">;
  deleteExpiredReceipts(tenantId: string, limit: number): Promise<number>;
  findReceipt(scope: WriteScope, key: string): Promise<ReceiptRecord | "erased" | null>;
  writeReceipt(
    scope: WriteScope,
    key: string,
    record: ReceiptRecord,
    seconds: number,
  ): Promise<void>;
  writeAmendment(scope: WriteScope, previousId: string, nextId: string): Promise<boolean>;
  readLineageForReview(tenantId: string, submissionId: string): Promise<SubmissionLineage | null>;
  writeCheckpoint(
    tenantId: string,
    submission: DraftRef,
    checkpoint: CheckpointAnswers & { readonly stepId: string },
  ): Promise<boolean>;
  readCheckpointForReview(
    tenantId: string,
    submissionId: string,
    stepId: string,
  ): Promise<SubmissionCheckpoint | null>;
  readSubmission(scope: WriteScope, id: string, lock: boolean): Promise<SubmissionRecord | null>;
  /** Read the submission and pinned publication from the same database snapshot. */
  readSubmissionWithRevision(
    scope: WriteScope,
    id: string,
  ): Promise<{ readonly submission: SubmissionRecord; readonly revision: PublishedForm } | null>;
  listCollectorSubmissions?(
    scope: WriteScope,
    query: CollectorSubmissionQuery,
  ): Promise<readonly CollectorSubmissionSummary[]>;
  readSubmissionFunnel(
    tenantId: string,
    input: SubmissionFunnelInput,
  ): Promise<SubmissionFunnel | null>;
  querySubmissions?(tenantId: string, query: ReviewStoreQuery): Promise<readonly ReviewRow[]>;
  aggregateSubmissions?(
    tenantId: string,
    filters: SubmissionFilters,
    measure?: ReviewMeasure,
  ): Promise<ReviewAggregate>;
  listSubmissions(tenantId: string, query: SubmissionQuery): Promise<readonly SubmissionSummary[]>;
  /** Return a nonempty prefix while matches remain, allowing one row above the byte budget. */
  listSubmissionsForExport(
    tenantId: string,
    query: SubmissionQuery & { readonly maxBatchBytes?: number },
    projection: SubmissionExportProjection,
  ): Promise<readonly SubmissionExportRow[]>;
  readSubmissionForReview(tenantId: string, id: string): Promise<ReviewSubmission | null>;
  /** Serialize this check across the collector and form for the lifetime of the transaction. */
  hasOtherFinalizedResponse?(
    scope: WriteScope,
    formId: string,
    submissionId: string,
  ): Promise<boolean>;
  /** Serialize this capacity check across the form for the lifetime of the transaction. */
  hasCapacityForCollector?(
    scope: WriteScope,
    formId: string,
    submissionId: string,
    maxCollectors: number,
  ): Promise<boolean>;
  eraseSubmission(tenantId: string, id: string): Promise<boolean>;
  eraseAbandonedDrafts?(
    tenantId: string,
    selector: {
      readonly formId: string | undefined;
      readonly lastSavedBefore: string;
      readonly limit: number;
    },
  ): Promise<number>;
  eraseCollectorSubmissions?(
    scope: WriteScope,
    selector: { readonly formId: string | undefined; readonly limit: number },
  ): Promise<EraseCollectorSubmissionsResult>;
  eraseSubmissionBatch(
    tenantId: string,
    selector: {
      readonly formId: string | undefined;
      readonly createdBefore: string | undefined;
      readonly limit: number;
    },
  ): Promise<EraseSubmissionBatchResult>;
  /** Store a pending predecessor on the draft and return it from scoped submission reads. */
  writeAmendmentDraft?(
    scope: WriteScope,
    submission: SubmissionRecord,
    isNew: boolean,
  ): Promise<void>;
  writeSubmission(
    scope: WriteScope,
    submission: SubmissionRecord,
    isNew: boolean,
    privateScores: PrivateScores,
  ): Promise<void>;
}

export interface FormsStore<Tx> {
  tenantId(value: string): string;
  transaction<R>(work: (session: FormsSession<Tx>) => Promise<R>): Promise<R>;
  readSnapshot<R>(work: (session: FormsSession<Tx>) => Promise<R>): Promise<R>;
  bind(tx: Tx): FormsSession<Tx>;
  /** Stable identity shared by wrappers of one transaction. Defaults to the transaction itself. */
  transactionKey?(tx: Tx): object | undefined;
  /** Supply a bound session when the driver gives the savepoint its own transaction handle. */
  savepoint<R>(tx: Tx, work: (session?: FormsSession<Tx>) => Promise<R>): Promise<R>;
}
