import {
  evaluateProgress,
  isRecord,
  isLookupId,
  isWellFormedText,
  listFields,
  listLookupReferences,
  lookupParameters,
  FORMS_LIMITS,
} from "@makerkit/forms-core";
import type {
  Answers,
  ChoiceOption,
  Definition,
  FlowField,
  LookupSource,
  Progress,
  CustomFields,
} from "@makerkit/forms-core";
import type { FormsSession, WriteScope } from "./store.ts";
import type { PreviewProgressRequest, PublishedRef, StartSubmissionOptions } from "./types.ts";
import type { createSignatureService } from "./signature.ts";
import { active, invalid, matches, option, snapshot, snapshotIssues } from "./lookup-snapshots.ts";
import { notFound, unsupportedStoreFeature } from "./validation.ts";
import { parsePreviewRequest, parseSubmissionContext } from "./request.ts";
import { readPreviewCollection } from "./preview.ts";

type ParametersMap = Readonly<Record<string, string>>;
export interface LookupQuery {
  readonly target: PreviewProgressRequest;
  /** Field ID, or alternating repeat IDs and stable row IDs followed by a field ID. */
  readonly path: readonly string[];
  readonly query: string;
  readonly limit?: number;
  readonly cursor?: string;
}
export interface LookupPage {
  readonly options: readonly ChoiceOption[];
  readonly nextCursor?: string;
}

/** Search an application-owned versioned source. Authorize the scoped caller and filters before returning results. */
export type LookupLoader<Tx> = (
  this: void,
  input: WriteScope & {
    readonly tx: Tx;
    readonly form: PublishedRef;
    readonly source: LookupSource;
    readonly path: readonly string[];
    readonly parameters: ParametersMap;
    readonly query: string;
    readonly limit: number;
    readonly cursor?: string;
  },
) => Promise<LookupPage>;

function lookupAt(
  definition: Definition,
  answers: Answers,
  progress: Progress,
  path: readonly string[],
) {
  if (!active(progress, path)) notFound();
  let fields: readonly FlowField[] = listFields(definition);
  let siblings: Readonly<Record<string, unknown>> = answers;
  for (let i = 0; i < path.length; i += 2) {
    const field = fields.find((field) => field.id === path[i]);
    if (!field) notFound();
    if (i === path.length - 1) {
      if (field.type !== "lookup" && field.type !== "multi_lookup") invalid();
      const parameters = lookupParameters(field, siblings);
      if (!parameters) invalid();
      const parents = new Set<string>();
      function collectParents(child: FlowField) {
        if (child.type !== "lookup" && child.type !== "multi_lookup") return;
        for (const binding of child.bindings ?? []) {
          if (parents.has(binding.field)) continue;
          parents.add(binding.field);
          const parent = fields.find((item) => item.id === binding.field);
          if (parent) collectParents(parent);
        }
      }
      collectParents(field);
      return { source: field.source, parameters, parents };
    }
    const rows = siblings[field.id];
    if (field.type !== "repeat" || !Array.isArray(rows)) invalid();
    const row: unknown = rows.find((row: unknown) => isRecord(row) && row.id === path[i + 1]);
    if (!isRecord(row) || !isRecord(row.values)) invalid();
    fields = field.fields;
    siblings = row.values;
  }
  return invalid();
}

function parseQuery(input: LookupQuery) {
  if (!isRecord(input)) invalid();
  const { path, query, cursor, limit = 25 } = input;
  if (
    !Array.isArray(path) ||
    path.length % 2 !== 1 ||
    path.length > 2 * FORMS_LIMITS.repeatDepth + 1 ||
    !path.every(isLookupId)
  )
    invalid();
  if (typeof query !== "string" || query.length > 200 || !isWellFormedText(query)) invalid();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) invalid();
  if (cursor !== undefined && (typeof cursor !== "string" || !cursor || cursor.length > 2113))
    invalid();
  return { path: [...path] as string[], query, limit, cursor };
}

export async function searchLookup<Tx>(
  session: FormsSession<Tx>,
  scope: WriteScope,
  input: LookupQuery,
  start: StartSubmissionOptions | undefined,
  customFields: CustomFields,
  signatures: ReturnType<typeof createSignatureService>,
  loader?: LookupLoader<Tx>,
): Promise<LookupPage> {
  const { path, query, limit, cursor } = parseQuery(input);
  const request = parsePreviewRequest(input.target);
  const context = parseSubmissionContext(start?.context, request.target.kind);
  const collection = await readPreviewCollection(session, scope, request, context, customFields);
  const { definition, answers, revision } = collection;
  const progress = evaluateProgress(definition, answers, customFields, {
    context: collection.context,
  });
  const { source, parameters, parents } = lookupAt(definition, answers, progress, path);
  if (parents.size) {
    const prefix = path.slice(0, -1);
    const ancestors = listLookupReferences(definition, answers).filter(
      (ref) =>
        ref.source.snapshot &&
        ref.path.length === path.length &&
        parents.has(ref.path.at(-1)!) &&
        prefix.every((part, i) => ref.path[i] === part),
    );
    const issues = await snapshotIssues(session, scope.tenantId, ancestors);
    if (issues.length) invalid();
  }
  const sign = (value: string) =>
    signatures.forPayload([
      "forms-lookup-v1",
      scope,
      revision.ref,
      request.target,
      path,
      source,
      parameters,
      query,
      limit,
      value,
    ]);
  let position: string | undefined;
  if (cursor !== undefined) {
    position = cursor.slice(65);
    if (cursor[64] !== ":" || !position || !(await sign(position).verify(cursor.slice(0, 64))))
      invalid();
  }
  let page: LookupPage;
  if (source.snapshot) {
    const rows = await snapshot(session, scope.tenantId, source);
    const term = query.trim().toLowerCase();
    const filtered = rows.filter(
      (row) => matches(row, parameters) && row.label.toLowerCase().includes(term),
    );
    const offset = Number(position ?? 0);
    const end = offset + limit;
    page = {
      options: filtered.slice(offset, end),
      ...(end < filtered.length && { nextCursor: String(end) }),
    };
  } else {
    if (!loader) unsupportedStoreFeature("Configure a lookup loader for this source.");
    page = await loader({
      ...scope,
      tx: session.tx,
      form: revision.ref,
      source,
      path,
      parameters,
      query,
      limit,
      ...(position && { cursor: position }),
    });
  }
  if (!page || !Array.isArray(page.options) || page.options.length > limit) invalid();
  const options = Array.from(page.options, option);
  if (new Set(options.map((item) => item.id)).size !== options.length) invalid();
  const next = page.nextCursor;
  if (next === undefined) return { options };
  if (
    typeof next !== "string" ||
    !next ||
    next.length > 2048 ||
    !isWellFormedText(next) ||
    next === position
  )
    invalid();
  return { options, nextCursor: (await sign(next).sign()) + ":" + next };
}
