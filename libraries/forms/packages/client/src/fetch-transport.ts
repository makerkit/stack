import { isPage } from "./lookup-search.ts";
import type { CollectorOperation, CollectorRequests, CollectorValues } from "@makerkit/forms/http";
import { FormsError } from "@makerkit/forms/errors";
import { checkBodyLimit } from "@makerkit/forms-core";
import type {
  FormTransport,
  PreviewResult,
  SubmitFailure,
  SubmitFailureCode,
  SubmitResult,
} from "./index.ts";
import { isRecognizedRejection } from "./response-validation.ts";

export interface FetchFormTransportOptions {
  readonly submitUrl: string | URL;
  readonly previewUrl?: string | URL;
  /** Maximum time to receive and read each response. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
  /** Optional UTF-8 request limit shared with the server. */
  readonly maxBodyBytes?: number;
  readonly fetch?: typeof globalThis.fetch;
}

const DEFAULT_TIMEOUT_MS = 30_000;

// Codes for 4xx answers without a recognized Forms body, such as a proxy's own 413.
const statusCodes: Readonly<Record<number, SubmitFailureCode>> = {
  401: "UNAUTHENTICATED",
  405: "METHOD_NOT_ALLOWED",
  413: "PAYLOAD_TOO_LARGE",
  415: "UNSUPPORTED_MEDIA_TYPE",
};

/**
 * A 4xx answer means the server, or an intermediary in front of it, refused the request
 * without committing it, so the session can settle it instead of retrying forever. The
 * body is used when it is a recognized Forms rejection; otherwise the status names it.
 */
async function rejectionFrom(response: Response): Promise<SubmitResult & { kind: "rejected" }> {
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    body = null;
  }

  if (
    typeof body === "object" &&
    body !== null &&
    (body as { kind?: unknown }).kind === "rejected" &&
    isRecognizedRejection((body as { problem?: unknown }).problem)
  ) {
    return body as SubmitResult & { kind: "rejected" };
  }
  return {
    kind: "rejected",
    problem: { code: statusCodes[response.status] ?? "REQUEST_REJECTED" },
  };
}
const MAX_TIMEOUT_MS = 2_147_483_647;

type RequestOptions = Omit<FetchFormTransportOptions, "submitUrl" | "previewUrl">;
export type CollectorResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "rejected"; readonly problem: SubmitFailure };
export interface FetchCollectorOptions extends RequestOptions {
  readonly url: (operation: CollectorOperation) => string | URL;
}
export type FetchCollectorClient = Required<FormTransport> & {
  readonly [K in keyof CollectorRequests]: (
    command: CollectorRequests[K],
  ) => Promise<CollectorResult<CollectorValues[K]>>;
};

function createPost(options: RequestOptions) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}.`);
  }
  const { maxBodyBytes } = options;
  if (maxBodyBytes !== undefined) checkBodyLimit(maxBodyBytes);
  const fetchRequest = options.fetch ?? globalThis.fetch.bind(globalThis);

  async function post<Result extends SubmitResult | PreviewResult | CollectorResult<unknown>>(
    url: string | URL,
    command: unknown,
    successKind: Result["kind"],
  ): Promise<Result> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("Forms request timed out."));
        controller.abort();
      }, timeoutMs);
    });

    try {
      // Also release the session if an injected fetch implementation ignores abort.
      return await Promise.race([
        requestJson<Result>(url, command, successKind, controller.signal),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestJson<
    Result extends SubmitResult | PreviewResult | CollectorResult<unknown>,
  >(
    url: string | URL,
    command: unknown,
    successKind: Result["kind"],
    signal: AbortSignal,
  ): Promise<Result> {
    const body = JSON.stringify(command);
    if (maxBodyBytes !== undefined && new TextEncoder().encode(body).byteLength > maxBodyBytes) {
      return { kind: "rejected", problem: { code: "PAYLOAD_TOO_LARGE" } } as Result;
    }
    const response = await fetchRequest(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body,
      signal,
    });

    if (response.status >= 400 && response.status < 500) {
      return (await rejectionFrom(response)) as Result;
    }
    // A server or intermediary failure can occur after the database committed, so the
    // session keeps the command and retries it with the same idempotency key.
    if (!response.ok) throw new Error("Forms endpoint unavailable.");

    const result = (await response.json()) as Result | null;
    if (result?.kind === successKind) return result;
    throw new Error("Unexpected Forms endpoint response.");
  }

  return post;
}

/** Send session commands to application-owned JSON endpoints using POST. */
export function createFetchFormTransport(options: FetchFormTransportOptions): FormTransport {
  const { submitUrl, previewUrl } = options;
  const post = createPost(options);
  const transport: FormTransport = {
    submit: (command) => post<SubmitResult>(submitUrl, command, "committed"),
  };
  if (previewUrl !== undefined) {
    transport.preview = (command) => post<PreviewResult>(previewUrl, command, "ready");
  }

  return transport;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validEnvelope(operation: keyof CollectorRequests, value: unknown): boolean {
  if (value === null)
    return operation === "view" || operation === "publication" || operation === "receipt";
  if (!record(value)) return false;
  switch (operation) {
    case "discard":
      return typeof value.discarded === "boolean";
    case "view":
      return record(value.submission) && record(value.publication) && record(value.progress);
    case "history":
      return Array.isArray(value.items) && "nextCursor" in value;
    case "publication":
      return (
        record(value.ref) &&
        record(value.definition) &&
        (value.acceptance === "open" ||
          value.acceptance === "closed" ||
          value.acceptance === "closing")
      );
    case "lookup":
      return isPage(value);
    case "previewFinalization":
      return (
        typeof value.token === "string" &&
        record(value.answers) &&
        record(value.submission) &&
        record(value.form)
      );
    case "receipt":
      if (value.status === "erased") return Object.keys(value).length === 1;
      return (
        (value.status === "draft" || value.status === "finalized") &&
        typeof value.replayed === "boolean" &&
        record(value.submission) &&
        typeof value.submission.id === "string" &&
        Number.isSafeInteger(value.submission.version)
      );
  }
}

/** The collector protocol also implements the session transport directly. */
export function createFetchCollectorClient(options: FetchCollectorOptions): FetchCollectorClient {
  const post = createPost(options);
  function method<K extends keyof CollectorRequests>(operation: K) {
    return async (command: CollectorRequests[K]) => {
      const result = await post<CollectorResult<CollectorValues[K]>>(
        options.url(operation),
        command,
        "ok",
      );
      if (result.kind === "ok" && !validEnvelope(operation, result.value)) {
        throw new FormsError("INVALID_REQUEST", "Unexpected collector response.");
      }
      return result;
    };
  }
  return {
    submit: (command) => post<SubmitResult>(options.url("submit"), command, "committed"),
    preview: (command) => post<PreviewResult>(options.url("preview"), command, "ready"),
    lookup: method("lookup"),
    view: method("view"),
    // A session write reference also carries local intent and checkpoint metadata.
    receipt: ({ form, idempotencyKey }) =>
      method("receipt")({ form: { id: form.id, revisionId: form.revisionId }, idempotencyKey }),
    discard: method("discard"),
    history: method("history"),
    previewFinalization: method("previewFinalization"),
    publication: method("publication"),
  };
}
