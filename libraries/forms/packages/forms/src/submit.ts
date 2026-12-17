import { verifySnapshots } from "./lookup-snapshots.ts";
import {
  evaluateFinalResult,
  listAttachmentReferences,
  listLookupReferences,
  validateAnswers,
  validateCheckpointAnswers,
} from "@makerkit/forms-core";
import type {
  Answers,
  CheckpointAnswers,
  Checked,
  ContextValues,
  CustomFields,
  Definition,
  FinalAnswers,
  PrivateScores,
} from "@makerkit/forms-core";
import { materializeAnswerChanges } from "./answer-changes.ts";
import { FormsError } from "./errors.ts";
import type { ParsedRequest } from "./request.ts";
import { respondentSubmission } from "./store.ts";
import type { FormsSession, SubmissionRecord, WriteScope } from "./store.ts";
import type {
  AcceptancePolicy,
  AttachmentVerifier,
  DraftRef,
  LookupVerifier,
  PolicyRef,
  PublishedRef,
  Receipt,
  SubmissionVerificationTarget,
} from "./types.ts";
import {
  definitionOf,
  notFound,
  requireCollectionContext,
  requireCurrentDraft,
  requireOpen,
  unsupportedStoreFeature,
} from "./validation.ts";

interface CollectionResult extends FinalAnswers {
  readonly privateScores?: PrivateScores;
  readonly checkpoint?: CheckpointAnswers & { readonly stepId: string };
}

interface SubmitOperation<Tx> {
  readonly migrationSource?: DraftRef;
  readonly session: FormsSession<Tx>;
  readonly scope: WriteScope;
  readonly request: ParsedRequest;
  readonly fingerprint: string;
  readonly verifyFingerprint: (fingerprint: string) => Promise<boolean>;
  readonly verifyPreviewToken: (
    form: PublishedRef,
    draft: DraftRef,
    answers: Answers,
    token: string,
  ) => Promise<boolean>;
  readonly receiptSeconds: number;
  readonly customFields: CustomFields;
  readonly context: ContextValues;
  readonly verifyAttachments?: AttachmentVerifier<Tx>;
  readonly verifyLookups?: LookupVerifier<Tx>;
  resolvePolicy(ref: PolicyRef): AcceptancePolicy<Tx>;
}

async function findPinnedForm<Tx>(
  operation: SubmitOperation<Tx>,
  replay: Receipt | null,
): Promise<PublishedRef> {
  const { session, scope, request } = operation;
  const { target } = request;
  if (target.kind === "new") {
    return { id: target.id, revisionId: target.revisionId };
  }

  const draft = await session.readSubmission(scope, target.id, false);
  if (!draft) {
    // Erasure can commit after the initial receipt lookup. A matched replay
    // must stop local recovery instead of restoring the erased answers.
    if (replay && (await session.findReceipt(scope, request.key)) === "erased") {
      throw new FormsError("SUBMISSION_ERASED", "The submission for this request was erased.");
    }
    notFound();
  }

  return draft.form;
}

async function findReplay<Tx>(operation: SubmitOperation<Tx>): Promise<Receipt | null> {
  const { session, scope, request, fingerprint } = operation;
  await session.lockRequest(scope, request.key);

  const replay = await session.findReceipt(scope, request.key);
  if (!replay) return null;
  if (replay === "erased") {
    throw new FormsError("SUBMISSION_ERASED", "The submission for this request was erased.");
  }

  if (
    replay.fingerprint !== fingerprint &&
    !(await operation.verifyFingerprint(replay.fingerprint))
  ) {
    throw new FormsError(
      "IDEMPOTENCY_CONFLICT",
      "The key was used for a different successful request.",
    );
  }
  return { ...replay.receipt, replayed: true };
}

async function requireActiveSubmissionWindow<Tx>(operation: SubmitOperation<Tx>): Promise<void> {
  const { session, request, receiptSeconds } = operation;
  if (request.requestExpiresAt === undefined) return;
  if (!session.checkSubmissionDeadline) {
    unsupportedStoreFeature("The store cannot enforce submission expiry.");
  }

  const window = await session.checkSubmissionDeadline(request.requestExpiresAt, receiptSeconds);
  if (window === "expired") {
    throw new FormsError(
      "SUBMISSION_WINDOW_EXPIRED",
      "The submission outcome could not be recovered.",
    );
  }
  if (window === "too_far") {
    throw new FormsError("INVALID_REQUEST", "The submission deadline exceeds the receipt window.");
  }
}

async function lockDraft<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  target: ParsedRequest["target"],
): Promise<SubmissionRecord | null> {
  if (target.kind === "new") return null;

  const draft = await session.readSubmission(scope, target.id, true);
  if (!draft) notFound();
  requireCurrentDraft(draft, target.version);
  return draft;
}

async function lockAmendmentPredecessor<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  form: PublishedRef,
  id: string,
): Promise<SubmissionRecord> {
  const record = await session.readSubmission(scope, id, true);
  if (!record || record.form.id !== form.id || record.status !== "finalized") notFound();

  return record;
}

function applyAnswerChanges(
  definition: Definition,
  previous: Answers | undefined,
  request: ParsedRequest,
  customFields: CustomFields,
  context: ContextValues,
): CollectionResult {
  const next = materializeAnswerChanges(definition, previous, request);
  const checked = checkCollection(definition, next, request, customFields, context);
  if (!checked.ok) {
    if (checked.issues.some((issue) => issue.code === "extension_failed")) {
      throw new FormsError("EXTENSION_FAILED", "A custom field extension failed.", checked.issues);
    }
    throw new FormsError("INVALID_ANSWERS", "Check the submitted answers.", checked.issues);
  }
  return checked.value;
}

function checkCollection(
  definition: Definition,
  answers: Answers,
  request: ParsedRequest,
  customFields: CustomFields,
  context: ContextValues,
): Checked<CollectionResult> {
  if (request.checkpointStepId !== undefined) {
    const checked = validateCheckpointAnswers(
      definition,
      request.checkpointStepId,
      answers,
      customFields,
      { context },
    );
    if (!checked.ok) return checked;
    const { draftAnswers, checkpoint } = checked.value;
    return {
      ok: true,
      value: {
        answers: draftAnswers,
        checkpoint: { ...checkpoint, stepId: request.checkpointStepId },
      },
    };
  }

  if (request.intent === "finalize")
    return evaluateFinalResult(definition, answers, customFields, { context });

  const draft = validateAnswers(definition, answers, false, customFields, { context });
  if (!draft.ok) return draft;

  return { ok: true, value: { answers: draft.value } };
}

function buildSubmission(
  form: PublishedRef,
  draft: SubmissionRecord | null,
  result: FinalAnswers,
  intent: ParsedRequest["intent"],
  context: ContextValues,
  amendsSubmissionId?: string,
): SubmissionRecord {
  const ref = Object.freeze({
    id: draft?.ref.id ?? crypto.randomUUID(),
    version: (draft?.ref.version ?? 0) + 1,
  });
  return Object.freeze({
    ref,
    form: Object.freeze(form),
    status: intent === "finalize" ? "finalized" : "draft",
    answers: Object.freeze(result.answers),
    ...(draft?.migratedFromId && { migratedFromId: draft.migratedFromId }),
    ...(intent === "save" && amendsSubmissionId !== undefined && { amendsSubmissionId }),
    ...(result.outcomeId !== undefined && { outcomeId: result.outcomeId }),
    ...(Object.keys(context).length > 0 && { context }),
  });
}

async function verifySubmissionReferences<Tx>(
  operation: SubmitOperation<Tx>,
  definition: Definition,
  submission: SubmissionRecord,
  checkpoint: CollectionResult["checkpoint"],
): Promise<void> {
  if (!checkpoint && submission.status !== "finalized") return;

  const answers = checkpoint?.answers ?? submission.answers;
  const attachments = listAttachmentReferences(definition, answers);
  const references = listLookupReferences(definition, answers);
  const lookups = references.filter((ref) => !ref.source.snapshot);
  const { verifyAttachments, verifyLookups, scope, session } = operation;
  await verifySnapshots(session, scope.tenantId, references);
  if (attachments.length > 0 && !verifyAttachments) {
    throw new FormsError(
      "ATTACHMENT_VERIFIER_REQUIRED",
      "This submission requires an attachment verifier.",
    );
  }
  if (lookups.length > 0 && !verifyLookups) {
    throw new FormsError("LOOKUP_VERIFIER_REQUIRED", "This submission requires a lookup verifier.");
  }

  const target: SubmissionVerificationTarget = checkpoint
    ? { intent: "checkpoint", stepId: checkpoint.stepId }
    : { intent: "finalize" };
  const input = {
    tenantId: scope.tenantId,
    collectorId: scope.collectorId,
    tx: session.tx,
    submission: submission.ref,
    form: submission.form,
    target,
  };
  if (attachments.length > 0 && verifyAttachments) {
    await verifyAttachments({ ...input, attachments });
  }
  if (lookups.length > 0 && verifyLookups) {
    await verifyLookups({ ...input, lookups });
  }
}

function amendmentAlreadyExists(): never {
  throw new FormsError("SUBMISSION_ALREADY_AMENDED", "This submission already has an amendment.");
}

async function writeSubmissionRecord<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  submission: SubmissionRecord,
  isNew: boolean,
  privateScores: PrivateScores,
): Promise<void> {
  if (submission.amendsSubmissionId === undefined) {
    await session.writeSubmission(scope, submission, isNew, privateScores);
    return;
  }

  if (!session.writeAmendmentDraft) {
    unsupportedStoreFeature("The store cannot persist amendment drafts.");
  }
  await session.writeAmendmentDraft(scope, submission, isNew);
}

async function linkFinalizedAmendment<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  submission: SubmissionRecord,
  predecessor: SubmissionRecord | undefined,
): Promise<void> {
  if (!predecessor || submission.status !== "finalized") return;

  const linked = await session.writeAmendment(scope, predecessor.ref.id, submission.ref.id);
  if (!linked) amendmentAlreadyExists();
}

async function writeSubmissionCheckpoint<Tx>(
  session: FormsSession<Tx>,
  tenantId: string,
  submission: SubmissionRecord["ref"],
  checkpoint: CollectionResult["checkpoint"],
): Promise<void> {
  if (!checkpoint) return;

  const captured = await session.writeCheckpoint(tenantId, submission, checkpoint);
  if (!captured) {
    throw new FormsError("CHECKPOINT_ALREADY_CAPTURED", "This checkpoint was already captured.");
  }
}

export async function persistSubmission<Tx>(operation: SubmitOperation<Tx>): Promise<Receipt> {
  const { session, scope, request, customFields } = operation;
  const { tenantId } = scope;

  // Look the key up before the draft: erasing a draft deletes it but keeps its receipts as
  // erased, so a retry of a write to an erased draft answers SUBMISSION_ERASED rather than
  // NOT_FOUND. Both lookups are scoped to the tenant and collector, and a replay is still
  // returned only while its draft is readable, as before.
  const replay = await findReplay(operation);
  const form = await findPinnedForm(operation, replay);
  if (replay) return replay;
  // The request lock serializes this decision with a concurrent attempt using the same key.
  await requireActiveSubmissionWindow(operation);

  // Acquire the shared acceptance lock before the exclusive draft lock.
  const revision = await session.readRevision(tenantId, form, true);
  if (!revision) notFound();

  const isNew = request.target.kind === "new";
  requireOpen(revision.acceptance, isNew);
  const definition = definitionOf(revision.definition, true, customFields);
  const source = operation.migrationSource;
  if (source) {
    const previous = await session.readSubmission(scope, source.id, true);
    if (!previous || previous.form.id !== form.id) notFound();
    requireCurrentDraft(previous, source.version);
    if (previous.amendsSubmissionId || previous.form.revisionId === form.revisionId) {
      throw new FormsError(
        "INVALID_REQUEST",
        "A migration needs a regular draft and a later revision.",
      );
    }
  }
  const draft = await lockDraft(session, scope, request.target);
  const amendsSubmissionId = request.amendsSubmissionId ?? draft?.amendsSubmissionId;
  const predecessor =
    amendsSubmissionId === undefined
      ? undefined
      : await lockAmendmentPredecessor(session, scope, form, amendsSubmissionId);

  if (predecessor && request.intent === "save") {
    const lineage = await session.readLineageForReview(tenantId, predecessor.ref.id);
    if (lineage?.nextSubmissionId) amendmentAlreadyExists();
  }

  const context = Object.freeze(
    requireCollectionContext(definition, isNew ? operation.context : draft?.context),
  );
  const result = applyAnswerChanges(definition, draft?.answers, request, customFields, context);
  if (request.expectedPreviewToken !== undefined) {
    const matches =
      draft &&
      (await operation.verifyPreviewToken(
        form,
        draft.ref,
        result.answers,
        request.expectedPreviewToken,
      ));
    if (!matches) {
      throw new FormsError("PREVIEW_MISMATCH", "The final answers no longer match the preview.");
    }
  }
  const submission = buildSubmission(
    form,
    draft,
    result,
    request.intent,
    context,
    amendsSubmissionId,
  );

  let policy: AcceptancePolicy<Tx> | undefined;
  if (request.intent === "finalize" && revision.policy) {
    policy = operation.resolvePolicy(revision.policy);
  }

  const privateScores = Object.freeze(result.privateScores ?? {});
  await writeSubmissionRecord(session, scope, submission, isNew, privateScores);
  if (source) {
    if (!session.linkDraftMigration) unsupportedStoreFeature("Draft migration is unavailable.");
    if (!(await session.linkDraftMigration(scope, source, submission.ref.id))) {
      throw new FormsError("INVALID_REQUEST", "A migration must target a later revision.");
    }
  }
  await linkFinalizedAmendment(session, scope, submission, predecessor);

  const { checkpoint } = result;
  await writeSubmissionCheckpoint(session, tenantId, submission.ref, checkpoint);
  await verifySubmissionReferences(operation, definition, submission, checkpoint);

  if (policy) {
    await policy.accept({
      tenantId,
      collectorId: scope.collectorId,
      tx: session.tx,
      submission: Object.freeze(respondentSubmission(submission)),
      ...(predecessor && { previousSubmission: Object.freeze(respondentSubmission(predecessor)) }),
      privateScores,
      context,
    });
  }

  const receipt = {
    submission: submission.ref,
    status: submission.status,
    ...(checkpoint && { checkpointStepId: checkpoint.stepId }),
    ...(submission.outcomeId !== undefined && { outcomeId: submission.outcomeId }),
  };
  await session.writeReceipt(
    scope,
    request.key,
    { fingerprint: operation.fingerprint, receipt },
    operation.receiptSeconds,
  );
  return { ...receipt, replayed: false };
}
