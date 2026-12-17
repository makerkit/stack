import { verifySnapshots, progressWithSnapshots } from "./lookup-snapshots.ts";
import { evaluateProgress, validateAnswers, listLookupReferences } from "@makerkit/forms-core";
import type { ContextValues, CustomFields } from "@makerkit/forms-core";
import { materializeAnswerChanges } from "./answer-changes.ts";
import { FormsError } from "./errors.ts";
import type { ParsedCollectionInput } from "./request.ts";
import type { FormsSession, SubmissionRecord, WriteScope } from "./store.ts";
import type { FinalizationPreview, ProgressPreview, PublishedForm } from "./types.ts";
import {
  definitionOf,
  notFound,
  requireCollectionContext,
  requireCurrentDraft,
  requireOpen,
} from "./validation.ts";

async function readPreviewTarget<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  target: ParsedCollectionInput["target"],
): Promise<{ readonly revision: PublishedForm; readonly submission?: SubmissionRecord }> {
  if (target.kind === "new") {
    const ref = { id: target.id, revisionId: target.revisionId };
    const revision = await session.readRevision(scope.tenantId, ref, false);
    if (!revision) notFound();

    requireOpen(revision.acceptance, true);
    return { revision };
  }

  const record = await session.readSubmissionWithRevision(scope, target.id);
  if (!record) notFound();

  requireOpen(record.revision.acceptance, false);
  requireCurrentDraft(record.submission, target.version);
  return record;
}

export async function readPreviewCollection<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  request: ParsedCollectionInput,
  startContext: ContextValues,
  customFields: CustomFields,
) {
  const { revision, submission } = await readPreviewTarget(session, scope, request.target);
  const definition = definitionOf(revision.definition, true, customFields);
  const context = requireCollectionContext(
    definition,
    submission ? submission.context : startContext,
  );
  const answers = materializeAnswerChanges(definition, submission?.answers, request);
  return { revision, submission, definition, context, answers };
}

export async function previewCollectionProgress<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  request: ParsedCollectionInput,
  startContext: ContextValues,
  customFields: CustomFields,
): Promise<ProgressPreview> {
  const { revision, submission, definition, context, answers } = await readPreviewCollection(
    session,
    scope,
    request,
    startContext,
    customFields,
  );
  const progress = evaluateProgress(definition, answers, customFields, {
    context,
    includeStepIssues: true,
    includeDraftIssues: true,
  });
  const draftIssues = progress.draftIssues ?? [];

  return {
    ...(await progressWithSnapshots(session, scope.tenantId, definition, answers, progress)),
    form: revision.ref,
    ...(submission && { submission: submission.ref }),
    canSave: draftIssues.length === 0,
    draftIssues,
  };
}

export async function previewCollectionFinalization<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  request: ParsedCollectionInput,
  customFields: CustomFields,
): Promise<Omit<FinalizationPreview, "token">> {
  if (request.target.kind !== "draft") {
    throw new FormsError("INVALID_REQUEST", "A finalization preview requires a saved draft.");
  }
  const { revision, submission, definition, context, answers } = await readPreviewCollection(
    session,
    scope,
    request,
    {},
    customFields,
  );
  if (!submission) notFound();

  const checked = validateAnswers(definition, answers, true, customFields, { context });
  if (!checked.ok) {
    throw new FormsError("INVALID_ANSWERS", "The submission has invalid answers.", checked.issues);
  }
  await verifySnapshots(session, scope.tenantId, listLookupReferences(definition, checked.value));
  return { form: revision.ref, submission: submission.ref, answers: checked.value };
}
