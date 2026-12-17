import { searchLookup as searchLookupPage } from "./lookup.ts";
import type { LookupLoader } from "./lookup.ts";
import { checkSnapshots, progressWithSnapshots } from "./lookup-snapshots.ts";
import { fieldLibrary } from "./field-library.ts";
import { parseReviewQuery, parseReviewAggregate } from "./reviewer-query.ts";
import { projectExportAnswers } from "./export-answers.ts";
import {
  analyzeDefinition,
  createFormsLimits,
  compareDefinitions,
  createCustomFields,
  evaluateProgress,
  projectHiddenFields,
  isFieldId,
  isRecord,
  projectRespondentDefinition,
} from "@makerkit/forms-core";
import type {
  FormsLimits,
  ContextValues,
  CustomFieldExtension,
  CustomFields,
  Definition,
} from "@makerkit/forms-core";
import { parseWindow, parseListForms, parseListRevisions } from "./catalog.ts";
import type {
  EditableForm,
  FormPage,
  ListFormsInput,
  ListRevisionsInput,
  RevisionPage,
} from "./catalog.ts";
import {
  collectorCursorParts,
  parseCollectorList,
  projectCollectorSummary,
} from "./collector-list.ts";
import type { CollectorSubmissionPage, ListCollectorSubmissionsInput } from "./collector-list.ts";
import { parseExport, streamSubmissionExport } from "./export.ts";
import type { SubmissionExportInput, SubmissionExportTarget } from "./export.ts";
import type {
  DefinitionPublicationLookup,
  FormsClient,
  FormsCollectorClient,
  FormsService,
  FormsTenantClient,
  PublishDefinitionInput,
  PublishFormInput,
} from "./client-types.ts";
import { FormsError } from "./errors.ts";
import { finalizationPreviewPayload } from "./finalization-preview.ts";
import {
  definitionOf,
  notFound,
  requireCurrentDraft,
  unsupportedStoreFeature,
} from "./validation.ts";
import { previewCollectionFinalization, previewCollectionProgress } from "./preview.ts";
import {
  parsePreviewRequest,
  parseRequest,
  parseSubmissionContext,
  requireId,
  requireToken,
  requireVersion,
} from "./request.ts";
import type { ParsedRequest } from "./request.ts";
import {
  parseEraseAbandonedDrafts,
  parseEraseCollectorSubmissions,
  parseEraseSubmissionBatch,
  parseListSubmissions,
  parseSubmissionFunnel,
} from "./review.ts";
import type {
  EraseAbandonedDraftsInput,
  EraseCollectorSubmissionsInput,
  EraseCollectorSubmissionsResult,
  EraseSubmissionBatchInput,
  EraseSubmissionBatchResult,
  ListSubmissionsInput,
  SubmissionPage,
  SubmissionFunnelInput,
} from "./review.ts";
import { persistSubmission } from "./submit.ts";
import { createSignatureService } from "./signature.ts";
import { respondentSubmission } from "./store.ts";
import type {
  FormRecord,
  FormsSession,
  FormsStore,
  PublicationRecord,
  SubmissionRecord,
  WriteScope,
} from "./store.ts";
import type {
  Acceptance,
  AcceptancePolicy,
  AttachmentVerifier,
  DraftRef,
  EditableRef,
  FinalizationPreview,
  LookupVerifier,
  PolicyRef,
  PreviewFinalizationRequest,
  PreviewProgressRequest,
  ProgressPreview,
  PublishedForm,
  PublishedRef,
  ErasedReceipt,
  Receipt,
  SubmissionReceiptLookup,
  StartSubmissionOptions,
  SubmissionProgress,
  SubmissionView,
  SubmitRequest,
} from "./types.ts";

// Transaction-level advisory locks are reentrant. A native transaction must
// finish one Forms operation before another bound client can use its session.
const activeTransactions = new Set<unknown>();
const MAX_RECEIPT_SECONDS = 2_147_483_647;

export interface FormsOptions<Tx> {
  /** Limits for new definitions and publications. Existing submissions remain pinned. */
  readonly limits?: Partial<FormsLimits>;
  readonly store: FormsStore<Tx>;
  /** Active signing secret for receipts and cursors. */
  readonly receiptSecret: string;
  /** Additional secrets accepted for verification during a rotation. */
  readonly receiptVerificationSecrets?: readonly string[];
  readonly receiptSeconds?: number;
  readonly policies?: readonly AcceptancePolicy<Tx>[];
  readonly customFields?: readonly CustomFieldExtension[];
  readonly verifyAttachments?: AttachmentVerifier<Tx>;
  readonly loadLookup?: LookupLoader<Tx>;
  readonly verifyLookups?: LookupVerifier<Tx>;
}

function policyKey(policy: PolicyRef): string {
  if (!isRecord(policy)) throw new FormsError("INVALID_REQUEST", "Invalid acceptance policy.");
  return JSON.stringify([requireToken(policy.id, "policy ID"), requireVersion(policy.version)]);
}

function publishedRef(ref: PublishedRef): PublishedRef {
  return { id: requireId(ref?.id), revisionId: requireId(ref?.revisionId) };
}

function versionedRef(ref: DraftRef): DraftRef {
  return { id: requireId(ref?.id), version: requireVersion(ref?.version) };
}

function publicationSettings(input: PublishFormInput) {
  const closeEarlierRevisions = input.closeEarlierRevisions ?? false;
  const defaultPreviousAcceptance = closeEarlierRevisions ? "closed" : "closing";
  const previousAcceptance =
    input.previousAcceptance === undefined ? defaultPreviousAcceptance : input.previousAcceptance;
  if (
    (input.closeEarlierRevisions !== undefined &&
      typeof input.closeEarlierRevisions !== "boolean") ||
    (closeEarlierRevisions && previousAcceptance !== "closed")
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid settings for closing earlier revisions.");
  }
  if (
    previousAcceptance !== "open" &&
    previousAcceptance !== "closing" &&
    previousAcceptance !== "closed"
  ) {
    throw new FormsError("INVALID_REQUEST", "Invalid acceptance state for the previous revision.");
  }
  return { previousAcceptance, closeEarlierRevisions };
}

function expectedLiveRevision(input: PublishFormInput): string | null | undefined {
  const expected = input.expectedPublishedRevisionId;
  return expected === undefined || expected === null ? expected : requireId(expected);
}

function requireLiveRevision(
  actual: PublishedRef | null,
  expected: string | null | undefined,
): void {
  if (expected !== undefined && (actual?.revisionId ?? null) !== expected) {
    throw new FormsError("STALE_REVISION", "The live form revision has changed.");
  }
}

function staleDefinition(): never {
  throw new FormsError("STALE_REVISION", "The form definition has changed.");
}

function requireMatchingPublication(
  record: PublicationRecord,
  settings: ReturnType<typeof publicationSettings>,
): void {
  if (
    record.previousAcceptance !== settings.previousAcceptance ||
    (record.closedEarlierRevisions === true) !== settings.closeEarlierRevisions
  ) {
    throw new FormsError(
      "PUBLICATION_CONFLICT",
      "This editable version was published with different acceptance settings.",
    );
  }
}

function publicView(record: PublishedForm, definition = definitionOf(record.definition, true)) {
  return {
    ref: record.ref,
    definition: projectRespondentDefinition(definition),
    acceptance: record.acceptance,
  };
}

/**
 * The canonical, scoped parts of a submit request that its idempotency fingerprint signs.
 * Persist no request body with the receipt. Optional parts are appended only when present,
 * so receipts stored before an option existed keep their fingerprints.
 */
function fingerprintParts(
  scope: WriteScope,
  request: ParsedRequest,
  context: ContextValues,
): unknown[] {
  const { key, target, intent, set, clear, items, checkpointStepId, amendsSubmissionId } = request;
  const parts: unknown[] = [scope.tenantId, scope.collectorId, key, target, intent, set, clear];

  if (items.length > 0) parts.push(items);
  if (Object.keys(context).length > 0) parts.push({ context });
  if (checkpointStepId !== undefined) parts.push({ checkpointStepId });
  if (amendsSubmissionId !== undefined) parts.push({ amendsSubmissionId });
  if (request.requestExpiresAt !== undefined) {
    parts.push({ requestExpiresAt: request.requestExpiresAt });
  }
  if (request.expectedPreviewToken !== undefined) {
    parts.push({ expectedPreviewToken: request.expectedPreviewToken });
  }
  return parts;
}

async function progressFor<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  definition: Definition,
  submission: SubmissionRecord,
  customFields: CustomFields,
): Promise<SubmissionProgress> {
  const progress = evaluateProgress(definition, submission.answers, customFields, {
    ...(submission.context && { context: submission.context }),
    ...(submission.status === "finalized" && { source: "finalized" }),
  });
  if (submission.status === "finalized" && submission.outcomeId !== undefined) {
    return { submission: submission.ref, ...progress, outcomeId: submission.outcomeId };
  }
  return {
    submission: submission.ref,
    ...(await progressWithSnapshots(session, tenantId, definition, submission.answers, progress)),
  };
}

export function createForms<Tx>(options: FormsOptions<Tx>): FormsService<Tx> {
  const signatures = createSignatureService(
    options.receiptSecret,
    options.receiptVerificationSecrets,
  );
  const receiptSeconds = options.receiptSeconds ?? 86_400;
  if (
    !Number.isInteger(receiptSeconds) ||
    receiptSeconds < 1 ||
    receiptSeconds > MAX_RECEIPT_SECONDS
  ) {
    throw new TypeError(`receiptSeconds must be an integer between 1 and ${MAX_RECEIPT_SECONDS}.`);
  }

  const { verifyAttachments, verifyLookups, loadLookup } = options;
  if (loadLookup !== undefined && typeof loadLookup !== "function")
    throw new FormsError("INVALID_REQUEST", "loadLookup must be a function.");
  if (verifyAttachments !== undefined && typeof verifyAttachments !== "function") {
    throw new TypeError("verifyAttachments must be a function.");
  }
  if (verifyLookups !== undefined && typeof verifyLookups !== "function") {
    throw new TypeError("verifyLookups must be a function.");
  }

  const customFields = createCustomFields(options.customFields ?? []);
  const limits = options.limits === undefined ? undefined : createFormsLimits(options.limits);

  function enforceLimits(definition: Definition) {
    if (!limits) return;
    const { violations } = analyzeDefinition(definition, { limits });
    if (violations.length > 0) {
      throw new FormsError(
        "INVALID_DEFINITION",
        "Definition exceeds configured limits.",
        violations.map(({ resource, path }) => ({
          code: "invalid",
          reason: "limit_" + resource,
          path,
        })),
      );
    }
  }

  const policies = new Map<string, AcceptancePolicy<Tx>>();
  for (const policy of options.policies ?? []) {
    if (!isRecord(policy)) throw new TypeError("Invalid forms policy registration.");

    const registration = Object.freeze({
      ...policy,
      id: policy.id,
      version: policy.version,
      // oxlint-disable-next-line typescript/unbound-method -- The frozen registration is the callback receiver.
      accept: policy.accept,
    });
    const key = policyKey(registration);
    if (typeof registration.accept !== "function") {
      throw new TypeError("A forms policy must provide an accept callback.");
    }
    if (policies.has(key)) throw new TypeError("Duplicate forms policy registration.");

    policies.set(key, registration);
  }

  function resolvePolicy(ref: PolicyRef) {
    const policy = policies.get(policyKey(ref));
    if (!policy)
      throw new FormsError("UNSUPPORTED_POLICY", "The required acceptance policy is unavailable.");
    return policy;
  }

  function scoped(tenantId: string, joined?: FormsSession<Tx>): FormsTenantClient {
    type Work<R> = (session: FormsSession<Tx>) => Promise<R>;

    function transactionKey(tx: Tx): unknown {
      return options.store.transactionKey?.(tx) ?? tx;
    }

    async function useSession<R>(
      session: FormsSession<Tx>,
      work: Work<R>,
      isolateWrite: boolean,
    ): Promise<R> {
      const { tx } = session;
      const key = transactionKey(tx);
      if (activeTransactions.has(key)) {
        throw new FormsError(
          "TRANSACTION_BUSY",
          "Await each Forms operation before starting another in the same transaction.",
        );
      }

      activeTransactions.add(key);
      try {
        if (!isolateWrite) return await work(session);

        return await options.store.savepoint(tx, (inner = session) => {
          if (transactionKey(inner.tx) === key) return work(inner);

          // Drizzle gives the policy a separate handle. Hold both guards until
          // the nested work finishes, without opening another savepoint.
          return useSession(inner, work, false);
        });
      } finally {
        activeTransactions.delete(key);
      }
    }

    function run<R>(work: Work<R>, isolateWrite = false): Promise<R> {
      if (joined) {
        return useSession(joined, work, isolateWrite);
      }
      return options.store.transaction((session) => useSession(session, work, false));
    }

    async function lockedForm(session: FormsSession<Tx>, ref: EditableRef) {
      const record = await session.readForm(tenantId, ref.id, true);
      if (!record) notFound();
      if (record.ref.version !== ref.version) staleDefinition();
      if (record.purging)
        throw new FormsError("COLLECTION_CLOSED", "Form deletion is in progress.");
      return record;
    }

    function changeArchive(form: EditableRef, archived: boolean) {
      const ref = versionedRef(form);
      return run(async (session) => {
        if (!session.setArchived) unsupportedStoreFeature("Archiving is unavailable.");
        const record = await lockedForm(session, ref);
        if (Boolean(record.archivedAt) === archived) return ref;
        if (!(await session.setArchived(tenantId, ref, archived))) staleDefinition();
        return { id: ref.id, version: ref.version + 1 };
      }, true);
    }

    function requireActiveForm(record: FormRecord) {
      if (record.archivedAt)
        throw new FormsError("COLLECTION_CLOSED", "Restore the archived form first.");
    }

    async function saveEditableDefinition(
      session: FormsSession<Tx>,
      ref: EditableRef,
      definition: Definition,
      binding?: PolicyRef | null,
    ): Promise<EditableRef> {
      enforceLimits(definition);
      let updated: boolean;
      if (binding === undefined) {
        updated = await session.updateForm(tenantId, ref, definition);
      } else {
        if (!session.updateFormWithPolicy) {
          unsupportedStoreFeature("The store cannot update an acceptance policy.");
        }
        updated = await session.updateFormWithPolicy(tenantId, ref, definition, binding);
      }

      if (!updated) {
        if (!(await session.readForm(tenantId, ref.id, false))) notFound();
        staleDefinition();
      }
      return { id: ref.id, version: ref.version + 1 };
    }

    async function publishRecord(
      session: FormsSession<Tx>,
      record: FormRecord,
      definition: Definition,
      published: PublishedRef,
      settings: ReturnType<typeof publicationSettings>,
    ): Promise<PublishedForm> {
      requireActiveForm(record);
      if (record.policy) resolvePolicy(record.policy);
      await checkSnapshots(session, tenantId, definition);
      if (settings.closeEarlierRevisions) {
        if (!session.publishClosingEarlier) {
          unsupportedStoreFeature("The store cannot close earlier revisions during publication.");
        }
        await session.publishClosingEarlier(tenantId, published, record, definition);
      } else {
        await session.publish(tenantId, published, record, definition, settings.previousAcceptance);
      }
      return {
        ref: published,
        definition: projectRespondentDefinition(definition),
        acceptance: "open",
      };
    }

    return {
      library: fieldLibrary(tenantId, run, customFields, enforceLimits),

      async createForm(input) {
        const key = requireToken(input.key, "form key");
        const definition = definitionOf(input.definition, false, customFields);
        enforceLimits(definition);
        const policy = input.policy === undefined ? null : resolvePolicy(input.policy);
        const ref = { id: crypto.randomUUID(), version: 1 };
        const binding = policy && { id: policy.id, version: policy.version };
        const created = await run(
          (session) => session.createForm(tenantId, ref.id, key, definition, binding),
          true,
        );
        if (!created) throw new FormsError("FORM_KEY_TAKEN", "This form key already exists.");
        return ref;
      },

      async purgeArchivedForm(input) {
        const ref = versionedRef(input.form);
        const { limit } = parseEraseSubmissionBatch({
          formId: ref.id,
          ...(input.limit !== undefined && { limit: input.limit }),
        });
        return run(async (session) => {
          if (!session.purgeArchivedForm) unsupportedStoreFeature("Form deletion is unavailable.");
          const record = await session.readForm(tenantId, ref.id, true);
          if (!record) return { erased: 0, hasMore: false };
          if (record.ref.version !== ref.version) staleDefinition();
          if (!record.archivedAt)
            throw new FormsError("INVALID_REQUEST", "Archive the form before deleting it.");
          return session.purgeArchivedForm(tenantId, ref, limit);
        }, true);
      },
      archiveForm: ({ form }) => changeArchive(form, true),
      restoreForm: ({ form }) => changeArchive(form, false),

      async renameForm(input) {
        const ref = versionedRef(input.form);
        const key = requireToken(input.key, "form key");
        return run(async (session) => {
          if (!session.renameForm) unsupportedStoreFeature("Renaming is unavailable.");
          const record = await lockedForm(session, ref);
          if (record.key === key) return ref;
          if (!(await session.renameForm(tenantId, ref, key))) staleDefinition();
          return { id: ref.id, version: ref.version + 1 };
        }, true);
      },

      async duplicateForm(input) {
        const ref = versionedRef(input.form);
        const key = requireToken(input.key, "form key");
        return run(async (session) => {
          const record = await lockedForm(session, ref);
          const definition = definitionOf(record.definition, true, customFields);
          enforceLimits(definition);
          if (record.policy) resolvePolicy(record.policy);
          const id = crypto.randomUUID();
          if (!(await session.createForm(tenantId, id, key, definition, record.policy))) {
            throw new FormsError("FORM_KEY_TAKEN", "A form with this key already exists.");
          }
          return { id, version: 1 };
        }, true);
      },

      async setCollectionWindow(input) {
        const ref = publishedRef(input.form);
        const window = parseWindow(input);
        await run(async (session) => {
          if (!session.setCollectionWindow)
            unsupportedStoreFeature("Collection windows are unavailable.");
          if (!(await session.setCollectionWindow(tenantId, ref, window))) notFound();
        }, true);
      },

      /** Authorize the caller to read unpublished definitions and private scoring rules. */
      async getEditableForm(id: string): Promise<EditableForm | null> {
        const formId = requireId(id);
        return run(async (session) => {
          const form = await session.readForm(tenantId, formId, false);
          if (!form) return null;

          return { ...form, definition: definitionOf(form.definition, true) };
        });
      },

      /** Authorize the caller to discover all forms in this tenant, including unpublished ones. */
      async listForms(input: ListFormsInput = {}): Promise<FormPage> {
        const { after, limit, filter } = parseListForms(input);
        const rows = await run((session) => {
          if (!filter.search && !filter.state) return session.listForms(tenantId, after, limit + 1);
          if (!session.searchForms) unsupportedStoreFeature("Catalog filters are unavailable.");
          return session.searchForms(tenantId, after, limit + 1, filter);
        });
        const items = rows.slice(0, limit);
        const last = items.at(-1);

        return { items, nextCursor: rows.length > limit && last ? last.key : null };
      },

      /** Authorize policy changes separately when the caller can edit form content. */
      async updateDefinition(input) {
        const ref = versionedRef(input.form);
        const definition = definitionOf(input.definition, false, customFields);
        let binding: PolicyRef | null | undefined = input.policy;
        if (binding !== undefined && binding !== null) {
          const { id, version } = resolvePolicy(binding);
          binding = { id, version };
        }

        return run((session) => saveEditableDefinition(session, ref, definition, binding), true);
      },

      /** Restore the content of a published revision into a new editable version. */
      async restoreDefinition(input: {
        readonly form: EditableRef;
        readonly fromRevisionId: string;
      }): Promise<EditableRef> {
        const ref = versionedRef(input.form);
        const sourceRef = { id: ref.id, revisionId: requireId(input.fromRevisionId) };

        return run(async (session) => {
          const source = await session.readRevision(tenantId, sourceRef, false);
          if (!source) notFound();

          const definition = definitionOf(source.definition, true, customFields);
          return saveEditableDefinition(session, ref, definition);
        }, true);
      },

      async publish(input: PublishFormInput): Promise<PublishedForm> {
        const ref = versionedRef(input.form);
        const expectedLive = expectedLiveRevision(input);
        const settings = publicationSettings(input);

        return run(async (session) => {
          const record = await session.readForm(tenantId, ref.id, true);
          if (!record) notFound();

          const existing = await session.readPublication(tenantId, ref);
          if (existing) {
            requireMatchingPublication(existing, settings);
            return publicView(existing);
          }

          requireLiveRevision(record.publishedRef, expectedLive);
          if (record.ref.version !== ref.version) staleDefinition();

          const definition = definitionOf(record.definition, true, customFields);
          enforceLimits(definition);
          const published = { id: ref.id, revisionId: crypto.randomUUID() };
          return publishRecord(session, record, definition, published, settings);
        }, true);
      },

      /** Recover an atomic definition publication using the originally supplied form and UUID. */
      async getDefinitionPublication(
        input: DefinitionPublicationLookup,
      ): Promise<PublishedForm | null> {
        const ref = versionedRef(input.form);
        const publicationId = requireId(input.publicationId);
        const expected = { id: ref.id, version: requireVersion(ref.version + 1) };

        return run(async (session) => {
          const publication = await session.readPublication(tenantId, expected);
          if (publication?.ref.revisionId !== publicationId) return null;

          return publicView(publication);
        });
      },

      /** Save and publish one reviewed definition. Reuse the same UUID when retrying. */
      async publishDefinition(input: PublishDefinitionInput): Promise<PublishedForm> {
        const ref = versionedRef(input.form);
        const published = { id: ref.id, revisionId: requireId(input.publicationId) };
        const next = { id: ref.id, version: requireVersion(ref.version + 1) };
        const expectedLive = expectedLiveRevision(input);
        const settings = publicationSettings(input);
        const definition = definitionOf(input.definition, false, customFields);

        return run(async (session) => {
          const record = await session.readForm(tenantId, ref.id, true);
          if (!record) notFound();

          const existing = await session.readPublication(tenantId, next);
          if (existing?.ref.revisionId === published.revisionId) {
            requireMatchingPublication(existing, settings);
            const changes = compareDefinitions(existing.definition, definition, customFields);
            if (!changes.ok || changes.value.length > 0) {
              throw new FormsError(
                "PUBLICATION_CONFLICT",
                "This publication used a different definition.",
              );
            }
            return publicView(existing);
          }

          if (await session.readRevision(tenantId, published, false)) {
            throw new FormsError("PUBLICATION_CONFLICT", "This publication ID is already in use.");
          }
          requireLiveRevision(record.publishedRef, expectedLive);
          if (record.ref.version !== ref.version) staleDefinition();

          const updated = await saveEditableDefinition(session, ref, definition);
          return publishRecord(
            session,
            { ...record, ref: updated, definition },
            definition,
            published,
            settings,
          );
        }, true);
      },

      /** Authorize the caller to read the form's publication history. */
      async listRevisions(input: ListRevisionsInput): Promise<RevisionPage> {
        const { formId, after, limit } = parseListRevisions(input);
        const rows = await run((session) =>
          session.listRevisions(tenantId, formId, after, limit + 1),
        );
        const items = rows.slice(0, limit);
        const last = items.at(-1);

        const nextCursor =
          rows.length > limit && last
            ? { ref: last.ref, editableVersion: last.editableVersion }
            : null;
        return { items, nextCursor };
      },

      async getPublishedForm(key: string) {
        const checked = requireToken(key, "form key");
        return run(async (session) => {
          const record = await session.getPublished(tenantId, checked);
          return record ? publicView(record) : null;
        });
      },

      async getRespondentDefinition(ref: PublishedRef) {
        return run(async (session) => {
          const record = await session.readRevision(tenantId, publishedRef(ref), false);
          return record ? publicView(record) : null;
        });
      },

      /** The application must authorize access to private authoring data. */
      async getRevisionForReview(ref: PublishedRef) {
        const checked = publishedRef(ref);
        return run(async (session) => {
          const revision = await session.readRevision(tenantId, checked, false);
          if (!revision) return null;

          return {
            ref: revision.ref,
            definition: definitionOf(revision.definition, true),
            acceptance: revision.acceptance,
          };
        });
      },

      /** The application must authorize a tenant reviewer before using this read. */
      async getSubmissionForReview(id: string) {
        const submissionId = requireId(id);
        return run((session) => session.readSubmissionForReview(tenantId, submissionId));
      },

      /** Authorize the reviewer to discover this submission and its linked revisions. */
      async getSubmissionLineageForReview(submissionId: string) {
        const id = requireId(submissionId);
        return run((session) => session.readLineageForReview(tenantId, id));
      },

      /** Authorize the reviewer for the submission before reading captured answers. */
      async getCheckpointForReview(submissionId: string, stepId: string) {
        const id = requireId(submissionId);
        if (!isFieldId(stepId))
          throw new FormsError("INVALID_REQUEST", "Invalid checkpoint step ID.");

        return run((session) => session.readCheckpointForReview(tenantId, id, stepId));
      },

      /** Authorize the reviewer for this form before reading its submission funnel. */
      async getSubmissionFunnelForReview(input: SubmissionFunnelInput) {
        const cohort = parseSubmissionFunnel(input);
        return run((session) => session.readSubmissionFunnel(tenantId, cohort));
      },

      async querySubmissionsForReview(input) {
        const { filters, order, limit, paths, selection, after } = parseReviewQuery(input);
        function cursorSignature(ref: DraftRef) {
          return signatures.forPayload([
            "forms-review-v2",
            tenantId,
            filters,
            order,
            paths,
            ref.id,
            ref.version,
          ]);
        }
        if (after && !(await cursorSignature(after).verify(input.cursor?.signature))) {
          throw new FormsError("INVALID_REQUEST", "The cursor does not match the review query.");
        }
        const rows = await run((session) => {
          if (!session.querySubmissions) unsupportedStoreFeature("Review queries are unavailable.");
          return session.querySubmissions(tenantId, {
            filters,
            order,
            after,
            limit: limit + 1,
            answerRootFields: [...selection.keys()],
          });
        });
        const items = rows
          .slice(0, limit)
          .map((row) => ({ ...row, answers: projectExportAnswers(row.answers, selection) }));
        const last = items.at(-1);
        if (!last || rows.length <= limit) return { items, nextCursor: null };
        return {
          items,
          nextCursor: {
            id: last.id,
            version: last.version,
            signature: await cursorSignature(last).sign(),
          },
        };
      },

      async aggregateSubmissionsForReview(input) {
        const { filters, measure } = parseReviewAggregate(input);
        return run((session) => {
          if (!session.aggregateSubmissions)
            unsupportedStoreFeature("Review aggregates are unavailable.");
          return session.aggregateSubmissions(tenantId, filters, measure);
        });
      },

      /** The application must authorize this tenant reviewer before listing a form. */
      async listSubmissionsForReview(input: ListSubmissionsInput): Promise<SubmissionPage> {
        const { filters, limit, after } = parseListSubmissions(input);
        const { formId, status, ...additional } = filters;
        const signature =
          Object.keys(additional).length === 0
            ? undefined
            : signatures.forPayload(["forms-review-filters-v1", tenantId, filters]);

        if (input.cursor) {
          const key = input.cursor.filterKey;
          const valid = signature ? await signature.verify(key) : key === undefined;
          if (!valid) {
            throw new FormsError(
              "INVALID_REQUEST",
              "The cursor does not match the submission filters.",
            );
          }
        }
        const rows = await run((session) =>
          session.listSubmissions(tenantId, { filters, after, limit: limit + 1 }),
        );
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        if (rows.length <= limit || !last) return { items, nextCursor: null };

        const filterKey = await signature?.sign();
        return {
          items,
          nextCursor: {
            id: last.id,
            createdAt: last.createdAt,
            formId,
            ...(status !== undefined && { status }),
            ...(filterKey !== undefined && { filterKey }),
          },
        };
      },

      /** The application must authorize access to all data selected for export. */
      async exportSubmissionsForReview(
        input: SubmissionExportInput,
        target: SubmissionExportTarget,
      ) {
        if (joined) {
          throw new FormsError(
            "INVALID_REQUEST",
            "Submission export requires its own read snapshot.",
          );
        }

        const query = parseExport(input, target);
        target.signal?.throwIfAborted();

        return options.store.readSnapshot((session) =>
          useSession(
            session,
            (snapshot) => streamSubmissionExport(snapshot, tenantId, query, target),
            false,
          ),
        );
      },

      /** The application must authorize submission erasure for this tenant. */
      async eraseSubmission(id: string) {
        const submissionId = requireId(id);
        const erased = await run(
          (session) => session.eraseSubmission(tenantId, submissionId),
          true,
        );
        return { erased };
      },

      /** The application must authorize every submission covered by this selector. */
      async eraseSubmissionBatch(
        input: EraseSubmissionBatchInput,
      ): Promise<EraseSubmissionBatchResult> {
        const selector = parseEraseSubmissionBatch(input);
        return run((session) => session.eraseSubmissionBatch(tenantId, selector), true);
      },

      /** Authorize the caller to erase the selected collector's responses. */
      async eraseCollectorSubmissions(
        input: EraseCollectorSubmissionsInput,
      ): Promise<EraseCollectorSubmissionsResult> {
        const { collectorId, ...selector } = parseEraseCollectorSubmissions(input);
        return run(async (session) => {
          if (!session.eraseCollectorSubmissions) {
            unsupportedStoreFeature("The store does not support erasure by collector.");
          }
          return session.eraseCollectorSubmissions({ tenantId, collectorId }, selector);
        }, true);
      },

      /** The application must authorize this retention operation for the tenant. */
      async eraseAbandonedDrafts(input: EraseAbandonedDraftsInput) {
        const selector = parseEraseAbandonedDrafts(input);
        const erased = await run(async (session) => {
          if (!session.eraseAbandonedDrafts) {
            unsupportedStoreFeature("The store does not support draft retention.");
          }
          return session.eraseAbandonedDrafts(tenantId, selector);
        }, true);
        return { erased };
      },

      /** Authorize the caller to run retention maintenance for this tenant. */
      async deleteExpiredReceipts(input: { readonly limit?: number } = {}) {
        if (!isRecord(input))
          throw new FormsError("INVALID_REQUEST", "Expected a receipt cleanup request.");

        const limit = input.limit === undefined ? 100 : input.limit;
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1_000) {
          throw new FormsError(
            "INVALID_REQUEST",
            "Receipt cleanup batch size must be between 1 and 1000.",
          );
        }

        const deleted = await run(
          (session) => session.deleteExpiredReceipts(tenantId, limit),
          true,
        );
        return { deleted };
      },

      async setAcceptance(input: { readonly form: PublishedRef; readonly acceptance: Acceptance }) {
        const ref = publishedRef(input.form);
        const { acceptance } = input;
        if (acceptance !== "open" && acceptance !== "closing" && acceptance !== "closed") {
          throw new FormsError("INVALID_REQUEST", "Invalid acceptance state.");
        }
        const updated = await run(async (session) => {
          if (acceptance !== "closed") {
            const record = await session.readForm(tenantId, ref.id, true);
            if (!record) notFound();
            requireActiveForm(record);
          }
          return session.setAcceptance(tenantId, ref, acceptance);
        }, true);
        if (!updated) notFound();
      },

      /** Bind an identity resolved by the application. Never use an unverified request value. */
      forCollector(collectorId: string): FormsCollectorClient {
        const scope: WriteScope = {
          tenantId,
          collectorId: requireToken(collectorId, "collector ID"),
        };
        async function submit(
          input: SubmitRequest,
          start?: StartSubmissionOptions,
          migrationSource?: DraftRef,
        ): Promise<Receipt> {
          const request = parseRequest(input);
          const context = parseSubmissionContext(start?.context, request.target.kind);
          const parts = fingerprintParts(scope, request, context);
          if (migrationSource) parts.push({ migrationSource });
          const signature = signatures.forPayload(parts);
          const fingerprint = await signature.sign();

          return run(
            (session) =>
              persistSubmission({
                session,
                scope,
                request,
                fingerprint,
                ...(migrationSource && { migrationSource }),
                verifyFingerprint: (old) => signature.verify(old),
                verifyPreviewToken: (form, draft, answers, token) => {
                  const payload = finalizationPreviewPayload(scope, form, draft, answers);
                  return signatures.forPayload(payload).verify(token);
                },
                receiptSeconds,
                customFields,
                context,
                resolvePolicy,
                ...(verifyAttachments && { verifyAttachments }),
                ...(verifyLookups && { verifyLookups }),
              }),
            true,
          );
        }

        return {
          async listSubmissions(
            input: ListCollectorSubmissionsInput,
          ): Promise<CollectorSubmissionPage> {
            const { formId, status, limit, after } = parseCollectorList(input);
            if (after) {
              const signature = signatures.forPayload(
                collectorCursorParts(scope, formId, status, after),
              );
              if (!(await signature.verify(input.cursor?.signature))) {
                throw new FormsError(
                  "INVALID_REQUEST",
                  "The cursor does not match the collector history.",
                );
              }
            }

            const rows = await run(async (session) => {
              if (!session.listCollectorSubmissions) {
                unsupportedStoreFeature("The store does not support collector history.");
              }
              return session.listCollectorSubmissions(scope, {
                formId,
                status,
                after,
                limit: limit + 1,
              });
            });
            const items = rows.slice(0, limit).map(projectCollectorSummary);
            const last = items.at(-1);
            if (!last || rows.length <= limit) return { items, nextCursor: null };

            const position = { id: last.ref.id, lastSavedAt: last.lastSavedAt };
            const signature = await signatures
              .forPayload(collectorCursorParts(scope, formId, status, position))
              .sign();
            return { items, nextCursor: { ...position, signature } };
          },

          async getSubmissionReceipt(
            input: SubmissionReceiptLookup,
          ): Promise<Receipt | ErasedReceipt | null> {
            const form = publishedRef(input.form);
            const key = requireToken(input.idempotencyKey, "idempotency key");

            return run(async (session) => {
              const stored = await session.findReceipt(scope, key);
              if (!stored) return null;
              // Erasure keeps only the scoped key, so the pinned revision cannot be checked. A
              // null here would read as "did not commit" and invite storing the answers again.
              if (stored === "erased") return { status: "erased" };

              const submission = await session.readSubmission(
                scope,
                stored.receipt.submission.id,
                false,
              );
              if (!submission) {
                // Under READ COMMITTED erasure can commit between the two reads.
                const latest = await session.findReceipt(scope, key);
                return latest === "erased" ? { status: "erased" } : null;
              }
              if (
                submission.form.id !== form.id ||
                submission.form.revisionId !== form.revisionId
              ) {
                return null;
              }

              return { ...stored.receipt, replayed: true };
            });
          },

          async getSubmission(id: string) {
            const checked = requireId(id);
            return run(async (session) => {
              const record = await session.readSubmission(scope, checked, false);
              return record ? respondentSubmission(record) : null;
            });
          },

          async discardDraft(submission: DraftRef) {
            const ref = versionedRef(submission);
            return run(async (session) => {
              const draft = await session.readSubmission(scope, ref.id, true);
              if (!draft) return { discarded: false };

              requireCurrentDraft(draft, ref.version);
              const discarded = await session.eraseSubmission(tenantId, ref.id);
              return { discarded };
            }, true);
          },

          async getHiddenFields(id: string) {
            const submissionId = requireId(id);
            return run(async (session) => {
              const submission = await session.readSubmission(scope, submissionId, false);
              if (!submission) return null;
              if (!submission.context) return {};

              const revision = await session.readRevision(tenantId, submission.form, false);
              if (!revision) notFound();

              const definition = definitionOf(revision.definition, true);
              return projectHiddenFields(definition, submission.context);
            });
          },

          async getProgress(id: string): Promise<SubmissionProgress | null> {
            const submissionId = requireId(id);
            return run(async (session) => {
              const record = await session.readSubmissionWithRevision(scope, submissionId);
              if (!record) return null;

              const definition = definitionOf(record.revision.definition, true, customFields);
              return progressFor(session, tenantId, definition, record.submission, customFields);
            });
          },

          async getSubmissionView(id: string): Promise<SubmissionView | null> {
            const submissionId = requireId(id);
            return run(async (session) => {
              const record = await session.readSubmissionWithRevision(scope, submissionId);
              if (!record) return null;

              const { submission, revision } = record;
              const definition = definitionOf(revision.definition, true, customFields);
              return {
                submission: respondentSubmission(submission),
                publication: publicView(revision, definition),
                progress: await progressFor(
                  session,
                  tenantId,
                  definition,
                  submission,
                  customFields,
                ),
                hiddenFields: projectHiddenFields(definition, submission.context ?? {}),
              };
            });
          },

          searchLookup(input, start) {
            return run((session) =>
              searchLookupPage(session, scope, input, start, customFields, signatures, loadLookup),
            );
          },
          async previewProgress(
            input: PreviewProgressRequest,
            start?: StartSubmissionOptions,
          ): Promise<ProgressPreview> {
            const request = parsePreviewRequest(input);
            const context = parseSubmissionContext(start?.context, request.target.kind);
            return run((session) =>
              previewCollectionProgress(session, scope, request, context, customFields),
            );
          },

          async previewFinalization(
            input: PreviewFinalizationRequest,
          ): Promise<FinalizationPreview> {
            const request = parsePreviewRequest(input);
            const preview = await run((session) =>
              previewCollectionFinalization(session, scope, request, customFields),
            );
            const payload = finalizationPreviewPayload(
              scope,
              preview.form,
              preview.submission,
              preview.answers,
            );
            return { ...preview, token: await signatures.forPayload(payload).sign() };
          },

          submit: (input, start) => submit(input, start),
          migrateDraft(input, start) {
            return submit(
              {
                form: input.form,
                answers: input.answers,
                intent: "save",
                idempotencyKey: input.idempotencyKey,
                ...(input.requestExpiresAt !== undefined && {
                  requestExpiresAt: input.requestExpiresAt,
                }),
              },
              start,
              versionedRef(input.from),
            );
          },
        };
      },
    };
  }

  function forTenant(tenantId: string): FormsClient<Tx> {
    const normalizedTenantId = options.store.tenantId(tenantId);

    return {
      ...scoped(normalizedTenantId),
      inTransaction(tx: Tx) {
        return scoped(normalizedTenantId, options.store.bind(tx));
      },
    };
  }

  return { forTenant };
}
