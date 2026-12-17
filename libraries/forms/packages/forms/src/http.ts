// Imports go through the main entry so the bundler keeps shared code there instead of
// splitting it into chunks.
import {
  checkBodyLimit,
  FormsError,
  DEFAULT_MAX_BODY_BYTES,
  AcceptanceRefused,
  isFormsError,
  parseSubmitRequest,
} from "./index.ts";
import type {
  LookupQuery,
  LookupPage,
  FormsErrorCode,
  DraftRef,
  PublishedRef,
  PublishedForm,
  FinalizationPreview,
  PreviewFinalizationRequest,
  PreviewProgressRequest,
  SubmissionReceiptLookup,
  SubmissionView,
  ListCollectorSubmissionsInput,
  CollectorSubmissionPage,
  ErasedReceipt,
  FormsService,
  Issue,
  Receipt,
  StartSubmissionOptions,
  SubmitRequest,
} from "./index.ts";

/** Who is submitting, resolved from authenticated server context, never from the body. */
export interface SubmitContext {
  readonly tenantId: string;
  readonly collectorId: string;
  /** Hidden-field values the server supplies when a submission starts. */
  readonly start?: StartSubmissionOptions;
}

/** Everything a custom {@link SubmitHandlerOptions.submit} needs. */
export interface SubmitCall<Tx> extends SubmitContext {
  readonly forms: FormsService<Tx>;
  /** The parsed and shape-checked command from the request body. */
  readonly command: SubmitRequest;
}

/** Options for {@link createSubmitHandler}. */
export interface SubmitHandlerOptions<Tx> {
  readonly forms: FormsService<Tx>;
  /**
   * Authenticates the request and returns the tenant and collector, or `null` to answer
   * 401. Throw a `Response` to answer with it unchanged.
   */
  readonly resolveContext: (
    request: Request,
  ) => Promise<SubmitContext | null> | SubmitContext | null;
  /**
   * Replaces the default `forTenant(tenantId).forCollector(collectorId).submit(...)`, for
   * example to submit inside a host transaction and enqueue follow-up work.
   */
  readonly submit?: (call: SubmitCall<Tx>) => Promise<Receipt>;
  /** Largest accepted body in bytes. Defaults to 256 KiB. */
  readonly maxBodyBytes?: number;
  /**
   * Called with every error that becomes a 500, so the application can log it. The
   * response itself never includes the error.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * Refusals the handler answers before a command reaches Forms: 401 `UNAUTHENTICATED`,
 * 405 `METHOD_NOT_ALLOWED`, 413 `PAYLOAD_TOO_LARGE` and 415 `UNSUPPORTED_MEDIA_TYPE`.
 */
export type SubmitHandlerRefusalCode =
  | "FORBIDDEN"
  | "UNAUTHENTICATED"
  | "METHOD_NOT_ALLOWED"
  | "PAYLOAD_TOO_LARGE"
  | "UNSUPPORTED_MEDIA_TYPE";

/** Every `problem.code` the handler can answer with. */
export type SubmitProblemCode = FormsErrorCode | SubmitHandlerRefusalCode;

/** The JSON body the handler answers with, as `@makerkit/forms-client` expects it. */
export type SubmitResponseBody =
  | { readonly kind: "committed"; readonly receipt: Receipt }
  | {
      readonly kind: "rejected";
      readonly problem: {
        readonly code: SubmitProblemCode;
        readonly issues?: readonly Issue[];
        readonly reason?: string;
      };
    };

// Refusals the respondent can act on. Every other Forms code is a server configuration
// fault and answers 500, which the client treats as an outcome it must recover.
const rejectionStatus: Partial<Record<FormsErrorCode, number>> = {
  INVALID_REQUEST: 400,
  UNSUPPORTED_DEFINITION: 400,
  NOT_FOUND: 404,
  STALE_REVISION: 409,
  PREVIEW_MISMATCH: 409,
  SUBMISSION_FINALIZED: 409,
  CHECKPOINT_ALREADY_CAPTURED: 409,
  SUBMISSION_ALREADY_AMENDED: 409,
  IDEMPOTENCY_CONFLICT: 409,
  COLLECTION_CLOSED: 410,
  SUBMISSION_ERASED: 410,
  SUBMISSION_WINDOW_EXPIRED: 410,
  INVALID_ANSWERS: 422,
  INVALID_CONTEXT: 422,
  ACCEPTANCE_REFUSED: 422,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function rejected(
  status: number,
  code: SubmitProblemCode,
  issues: readonly Issue[] = [],
  reason?: string,
  headers: Record<string, string> = {},
): Response {
  const problem = {
    code,
    ...(issues.length > 0 && { issues }),
    ...(reason !== undefined && { reason }),
  };
  const response = json(status, { kind: "rejected", problem } satisfies SubmitResponseBody);
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}

class BodyTooLarge extends Error {}

/** Reads the body as text, stopping as soon as it exceeds `limit` bytes. */
async function readBody(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  if (!request.body) return "";

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;

    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function isJson(request: Request): boolean {
  const type = request.headers.get("content-type") ?? "";
  return type.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function errorResponse(error: unknown, onError: ((error: unknown) => void) | undefined): Response {
  if (isFormsError(error)) {
    const status = rejectionStatus[error.code];
    if (status !== undefined) {
      const reason = error instanceof AcceptanceRefused ? error.reason : undefined;
      return rejected(status, error.code, error.issues, reason);
    }
  }
  onError?.(error);
  return json(500, { message: "The submission could not be completed." });
}

/**
 * Builds a Fetch API handler for the submit endpoint of `createFetchFormTransport`. It
 * authenticates through `resolveContext`, reads a bounded JSON body, checks its shape and
 * answers `{ kind: "committed", receipt }` or `{ kind: "rejected", problem }`.
 *
 * Status codes: 200 committed; 400, 404, 409, 410 and 422 for refusals the respondent can
 * act on; 401 `UNAUTHENTICATED` when `resolveContext` returns `null`; 405
 * `METHOD_NOT_ALLOWED`, 413 `PAYLOAD_TOO_LARGE` and 415 `UNSUPPORTED_MEDIA_TYPE` for
 * malformed requests; 500 for server faults, which the client retries with the same
 * idempotency key. Every 4xx carries a `{ kind: "rejected", problem: { code } }` body, so
 * the client can tell a definitive refusal from an outcome it must recover.
 *
 * @example
 * ```ts
 * const handleSubmit = createSubmitHandler({
 *   forms,
 *   resolveContext: async (request) => {
 *     const user = await authenticate(request);
 *     return user ? { tenantId: user.orgId, collectorId: user.id } : null;
 *   },
 * });
 * ```
 */
export function createSubmitHandler<Tx>(
  options: SubmitHandlerOptions<Tx>,
): (request: Request) => Promise<Response> {
  const { forms } = options;
  const submit =
    options.submit ??
    ((call: SubmitCall<Tx>) =>
      call.forms
        .forTenant(call.tenantId)
        .forCollector(call.collectorId)
        .submit(call.command, call.start));
  return jsonHandler(options, parseSubmitRequest, async (context, command) => {
    // Only starts may supply host values. Drafts retain their pinned context.
    const { start, ...scope } = context;
    const call = command.form && start ? { ...scope, start } : scope;
    const receipt = await submit({ ...call, forms, command });
    return { kind: "committed", receipt } satisfies SubmitResponseBody;
  });
}

type Handler = (request: Request) => Promise<Response>;

function jsonHandler<Tx, Command>(
  options: SubmitHandlerOptions<Tx>,
  parse: (body: unknown) => Command,
  handle: (context: SubmitContext, command: Command) => Promise<unknown>,
): Handler {
  const { onError, maxBodyBytes = DEFAULT_MAX_BODY_BYTES } = options;
  checkBodyLimit(maxBodyBytes);
  return async (request) => {
    if (request.method !== "POST")
      return rejected(405, "METHOD_NOT_ALLOWED", [], undefined, { Allow: "POST" });
    if (!isJson(request)) return rejected(415, "UNSUPPORTED_MEDIA_TYPE");
    try {
      const context = await options.resolveContext(request);
      if (!context) return rejected(401, "UNAUTHENTICATED");
      let command: Command;
      try {
        const body: unknown = JSON.parse(await readBody(request, maxBodyBytes));
        command = parse(body);
      } catch (error) {
        if (error instanceof BodyTooLarge) return rejected(413, "PAYLOAD_TOO_LARGE");
        // A failure before receipt lookup cannot settle an uncertain submission.
        return rejected(400, "INVALID_REQUEST", isFormsError(error) ? error.issues : []);
      }
      return json(200, await handle(context, command));
    } catch (error) {
      if (error instanceof Response) return error;
      return errorResponse(error, onError);
    }
  };
}

export interface CollectorRequests {
  readonly lookup: LookupQuery;
  readonly previewFinalization: PreviewFinalizationRequest;
  readonly view: { readonly id: string };
  readonly receipt: SubmissionReceiptLookup;
  readonly discard: DraftRef;
  readonly history: ListCollectorSubmissionsInput;
  readonly publication: PublishedRef | { readonly key: string };
}
export interface CollectorValues {
  readonly lookup: LookupPage;
  readonly previewFinalization: FinalizationPreview;
  readonly view: SubmissionView | null;
  readonly receipt: Receipt | ErasedReceipt | null;
  readonly discard: { readonly discarded: boolean };
  readonly history: CollectorSubmissionPage;
  readonly publication: PublishedForm | null;
}
export type CollectorOperation = "submit" | "preview" | keyof CollectorRequests;
export type CollectorHandlers = Readonly<Record<CollectorOperation, Handler>>;
export interface CollectorHandlerOptions<Tx> extends Omit<
  SubmitHandlerOptions<Tx>,
  "resolveContext"
> {
  /** Authenticate and authorize each operation before the body is read. */
  readonly resolveContext: (
    request: Request,
    operation: CollectorOperation,
  ) => ReturnType<SubmitHandlerOptions<Tx>["resolveContext"]>;
  /** Optional additional publication or submission authorization after decoding. */
  readonly authorize?: (
    context: SubmitContext,
    operation: CollectorOperation,
    command: unknown,
  ) => boolean | Promise<boolean>;
}

function objectCommand(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  ) {
    throw new FormsError("INVALID_REQUEST", "Unexpected collector command.");
  }
  return input as Record<string, unknown>;
}

/** Separate POST handlers for application-owned routes. Identity never comes from JSON. */
export function createCollectorHandlers<Tx>(
  options: CollectorHandlerOptions<Tx>,
): CollectorHandlers {
  const { forms, authorize } = options;
  function settings(operation: CollectorOperation): SubmitHandlerOptions<Tx> {
    return { ...options, resolveContext: (request) => options.resolveContext(request, operation) };
  }
  async function allow(scope: SubmitContext, operation: CollectorOperation, command: unknown) {
    if (authorize && !(await authorize(scope, operation, command)))
      throw rejected(403, "FORBIDDEN");
  }
  function collector(scope: SubmitContext) {
    return forms.forTenant(scope.tenantId).forCollector(scope.collectorId);
  }
  function endpoint<K extends keyof CollectorRequests>(
    operation: K,
    keys: readonly string[],
    work: (scope: SubmitContext, input: CollectorRequests[K]) => Promise<CollectorValues[K]>,
  ): Handler {
    return jsonHandler(
      settings(operation),
      (body) => objectCommand(body, keys),
      async (scope, command) => {
        await allow(scope, operation, command);
        // The scoped service performs domain validation of IDs, versions and nested values.
        const value = await work(scope, command as unknown as CollectorRequests[K]);
        return { kind: "ok", value };
      },
    );
  }
  return {
    submit: createSubmitHandler({
      ...settings("submit"),
      async submit(call) {
        const context: SubmitContext = {
          tenantId: call.tenantId,
          collectorId: call.collectorId,
          ...(call.start && { start: call.start }),
        };
        await allow(context, "submit", call.command);
        if (options.submit) return options.submit(call);
        return collector(context).submit(call.command, call.start);
      },
    }),
    preview: jsonHandler(
      settings("preview"),
      (body) => objectCommand(body, ["form", "answers", "submission", "changes"]),
      async (scope, body) => {
        await allow(scope, "preview", body);
        const progress = await collector(scope).previewProgress(
          body as unknown as PreviewProgressRequest,
          body.form ? scope.start : undefined,
        );
        return { kind: "ready", progress };
      },
    ),
    lookup: endpoint("lookup", ["target", "path", "query", "cursor", "limit"], (scope, command) =>
      collector(scope).searchLookup(
        command,
        command.target && typeof command.target === "object" && "form" in command.target
          ? scope.start
          : undefined,
      ),
    ),
    previewFinalization: endpoint(
      "previewFinalization",
      ["submission", "changes"],
      (scope, command) => collector(scope).previewFinalization(command),
    ),
    view: endpoint("view", ["id"], (scope, command) =>
      collector(scope).getSubmissionView(command.id),
    ),
    receipt: endpoint("receipt", ["form", "idempotencyKey"], (scope, command) => {
      objectCommand(command.form, ["id", "revisionId"]);
      return collector(scope).getSubmissionReceipt(command);
    }),
    discard: endpoint("discard", ["id", "version"], (scope, command) =>
      collector(scope).discardDraft(command),
    ),
    history: endpoint("history", ["formId", "cursor", "status", "limit"], (scope, command) =>
      collector(scope).listSubmissions(command),
    ),
    publication: endpoint("publication", ["key", "id", "revisionId"], (scope, command) => {
      const tenant = forms.forTenant(scope.tenantId);
      if ("key" in command) {
        objectCommand(command, ["key"]);
        return tenant.getPublishedForm(command.key);
      }
      return tenant.getRespondentDefinition(command);
    }),
  };
}
