import type { LookupQuery, LookupPage } from "./lookup.ts";
import type { FieldLibrary } from "./field-library.ts";
import type {
  ReviewQuery,
  ReviewPage,
  ReviewAggregateInput,
  ReviewAggregate,
} from "./reviewer-query.ts";
import type { ContextValues, Definition } from "@makerkit/forms-core";
import type {
  CollectionWindow,
  EditableForm,
  FormPage,
  ListFormsInput,
  ListRevisionsInput,
  RevisionPage,
} from "./catalog.ts";
import type { CollectorSubmissionPage, ListCollectorSubmissionsInput } from "./collector-list.ts";
import type { SubmissionExportInput, SubmissionExportTarget } from "./export.ts";
import type {
  EraseAbandonedDraftsInput,
  EraseCollectorSubmissionsInput,
  EraseCollectorSubmissionsResult,
  EraseSubmissionBatchInput,
  EraseSubmissionBatchResult,
  ListSubmissionsInput,
  SubmissionFunnel,
  SubmissionFunnelInput,
  SubmissionPage,
} from "./review.ts";
import type {
  Acceptance,
  DraftRef,
  EditableRef,
  FinalizationPreview,
  PolicyRef,
  PreviewFinalizationRequest,
  PreviewProgressRequest,
  ProgressPreview,
  PublishedForm,
  PublishedRef,
  ErasedReceipt,
  Receipt,
  ReviewSubmission,
  StartSubmissionOptions,
  Submission,
  SubmissionCheckpoint,
  SubmissionLineage,
  SubmissionProgress,
  SubmissionReceiptLookup,
  SubmissionView,
  SubmitRequest,
  MigrateDraftInput,
} from "./types.ts";

/** Settings for {@link FormsTenantClient.publish}. */
export interface PublishFormInput {
  readonly form: EditableRef;
  readonly previousAcceptance?: Acceptance;
  /** Require the reviewed live revision. Null expects the first publication. */
  readonly expectedPublishedRevisionId?: string | null;
  readonly closeEarlierRevisions?: boolean;
}

/** Identifies one atomic save-and-publish, so a retry can recover its result. */
export interface DefinitionPublicationLookup {
  readonly form: EditableRef;
  readonly publicationId: string;
}

/** Input of {@link FormsTenantClient.publishDefinition}. The definition is checked at runtime. */
export interface PublishDefinitionInput extends PublishFormInput, DefinitionPublicationLookup {
  readonly definition: Definition;
}

/**
 * A respondent's view of one tenant's forms, bound to an identity the application
 * authenticated. Returned by {@link FormsTenantClient.forCollector}.
 */
export interface FormsCollectorClient {
  listSubmissions(input: ListCollectorSubmissionsInput): Promise<CollectorSubmissionPage>;
  /**
   * Recover a committed receipt without attempting a submission. Answers `{ status: "erased" }`
   * when the write committed and its submission was erased or discarded since; erasure keeps
   * only the tenant, collector, key and expiry, so that answer ignores the pinned publication
   * and becomes `null` once the receipt expires. Answers `null` when the outcome is unknown:
   * the write did not commit, its receipt expired, or it is out of scope.
   */
  getSubmissionReceipt(input: SubmissionReceiptLookup): Promise<Receipt | ErasedReceipt | null>;
  getSubmission(id: string): Promise<Submission | null>;
  discardDraft(submission: DraftRef): Promise<{ discarded: boolean }>;
  getHiddenFields(id: string): Promise<ContextValues | null>;
  getProgress(id: string): Promise<SubmissionProgress | null>;
  getSubmissionView(id: string): Promise<SubmissionView | null>;
  searchLookup(input: LookupQuery, start?: StartSubmissionOptions): Promise<LookupPage>;
  previewProgress(
    input: PreviewProgressRequest,
    start?: StartSubmissionOptions,
  ): Promise<ProgressPreview>;
  previewFinalization(input: PreviewFinalizationRequest): Promise<FinalizationPreview>;
  /** Explicitly supersede the source with a new draft on a later publication. */
  migrateDraft(input: MigrateDraftInput, start?: StartSubmissionOptions): Promise<Receipt>;
  /** Saves or finalizes. The request is validated at runtime whatever its static type. */
  submit(input: SubmitRequest, start?: StartSubmissionOptions): Promise<Receipt>;
}

/**
 * One tenant's forms: authoring, publication, review and retention. The application
 * authorizes the caller for the tenant before using it.
 */
export interface FormsTenantClient {
  readonly library: FieldLibrary;
  /** Creates an editable form. The definition is validated again at runtime. */
  createForm(input: {
    readonly key: string;
    readonly definition: Definition;
    readonly policy?: PolicyRef;
  }): Promise<EditableRef>;
  renameForm(input: { readonly form: EditableRef; readonly key: string }): Promise<EditableRef>;
  duplicateForm(input: { readonly form: EditableRef; readonly key: string }): Promise<EditableRef>;
  /** Irreversible. Repeat with the same archived ref until hasMore is false. */
  purgeArchivedForm(input: {
    readonly form: EditableRef;
    readonly limit?: number;
  }): Promise<EraseSubmissionBatchResult>;
  archiveForm(input: { readonly form: EditableRef }): Promise<EditableRef>;
  /** Restore the catalog entry. Collections remain closed until explicitly reopened. */
  restoreForm(input: { readonly form: EditableRef }): Promise<EditableRef>;
  /** Replace both UTC bounds. Opens inclusively, closes exclusively. */
  setCollectionWindow(input: CollectionWindow & { readonly form: PublishedRef }): Promise<void>;
  /** Authorize the caller to read unpublished definitions and private scoring rules. */
  getEditableForm(id: string): Promise<EditableForm | null>;
  /** Authorize the caller to discover all forms in this tenant, including unpublished ones. */
  listForms(input?: ListFormsInput): Promise<FormPage>;
  /**
   * Authorize policy changes separately when the caller can edit form content. The
   * definition is validated again at runtime.
   */
  updateDefinition(input: {
    readonly form: EditableRef;
    readonly definition: Definition;
    readonly policy?: PolicyRef | null;
  }): Promise<EditableRef>;
  /** Restore the content of a published revision into a new editable version. */
  restoreDefinition(input: {
    readonly form: EditableRef;
    readonly fromRevisionId: string;
  }): Promise<EditableRef>;
  publish(input: PublishFormInput): Promise<PublishedForm>;
  /** Recover an atomic definition publication using the originally supplied form and UUID. */
  getDefinitionPublication(input: DefinitionPublicationLookup): Promise<PublishedForm | null>;
  /** Save and publish one reviewed definition. Reuse the same UUID when retrying. */
  publishDefinition(input: PublishDefinitionInput): Promise<PublishedForm>;
  /** Authorize the caller to read the form's publication history. */
  listRevisions(input: ListRevisionsInput): Promise<RevisionPage>;
  getPublishedForm(key: string): Promise<PublishedForm | null>;
  getRespondentDefinition(ref: PublishedRef): Promise<PublishedForm | null>;
  /** The application must authorize access to private authoring data. */
  getRevisionForReview(ref: PublishedRef): Promise<PublishedForm | null>;
  /** The application must authorize a tenant reviewer before using this read. */
  getSubmissionForReview(id: string): Promise<ReviewSubmission | null>;
  /** Authorize the reviewer to discover this submission and its linked revisions. */
  getSubmissionLineageForReview(submissionId: string): Promise<SubmissionLineage | null>;
  /** Authorize the reviewer for the submission before reading captured answers. */
  getCheckpointForReview(
    submissionId: string,
    stepId: string,
  ): Promise<SubmissionCheckpoint | null>;
  /** Authorize the reviewer for this form before reading its submission funnel. */
  getSubmissionFunnelForReview(input: SubmissionFunnelInput): Promise<SubmissionFunnel | null>;
  /** The application must authorize this tenant reviewer before listing a form. */
  querySubmissionsForReview(input: ReviewQuery): Promise<ReviewPage>;
  aggregateSubmissionsForReview(input: ReviewAggregateInput): Promise<ReviewAggregate>;
  listSubmissionsForReview(input: ListSubmissionsInput): Promise<SubmissionPage>;
  /** The application must authorize access to all data selected for export. */
  exportSubmissionsForReview(
    input: SubmissionExportInput,
    target: SubmissionExportTarget,
  ): Promise<{ count: number }>;
  /** The application must authorize submission erasure for this tenant. */
  eraseSubmission(id: string): Promise<{ erased: boolean }>;
  /** The application must authorize every submission covered by this selector. */
  eraseSubmissionBatch(input: EraseSubmissionBatchInput): Promise<EraseSubmissionBatchResult>;
  /** Authorize the caller to erase the selected collector's responses. */
  eraseCollectorSubmissions(
    input: EraseCollectorSubmissionsInput,
  ): Promise<EraseCollectorSubmissionsResult>;
  /** The application must authorize this retention operation for the tenant. */
  eraseAbandonedDrafts(input: EraseAbandonedDraftsInput): Promise<{ erased: number }>;
  /** Authorize the caller to run retention maintenance for this tenant. */
  deleteExpiredReceipts(input?: { readonly limit?: number }): Promise<{ deleted: number }>;
  setAcceptance(input: {
    readonly form: PublishedRef;
    readonly acceptance: Acceptance;
  }): Promise<void>;
  /** Bind an identity resolved by the application. Never use an unverified request value. */
  forCollector(collectorId: string): FormsCollectorClient;
}

/** {@link FormsTenantClient} plus joining a host transaction. */
export interface FormsClient<Tx> extends FormsTenantClient {
  /**
   * The same client bound to the host's open transaction `tx`. Use it only while that
   * transaction is active and await each call before the next.
   */
  inTransaction(tx: Tx): FormsTenantClient;
}

/** The Forms service returned by `createForms`. It is tenant-agnostic. */
export interface FormsService<Tx> {
  /** The client for one tenant. Derive the tenant from authenticated server context. */
  forTenant(tenantId: string): FormsClient<Tx>;
}
