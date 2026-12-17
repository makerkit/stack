/** Each query must be a standalone PostgreSQL statement at READ COMMITTED. */
export interface WebhookExecutor {
  query(sql: string, params: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** Immutable booking event as transmitted. Position is a decimal bigint string. */
export interface WebhookEvent {
  version: 1;
  tenantId: string;
  eventId: string;
  bookingId: string;
  sequence: number;
  position: string;
  occurredAt: string;
  type: string;
  payload: Record<string, unknown>;
}

export interface WebhookConsumer {
  tenantId: string;
  consumerId: string;
}

export interface WebhookDestination extends WebhookConsumer {
  /** Trusted, server-configured HTTPS URL. Redirects are refused. */
  endpoint: string;
  /** HMAC secret containing at least 32 UTF-8 bytes. */
  secret: string;
}

export interface WebhookDispatcherOptions {
  executor: WebhookExecutor;
  /** Booking schema. Defaults to booking. */
  schema?: string;
  /** HTTP timeout in milliseconds. Defaults to 10,000. Maximum 60,000. */
  timeoutMs?: number;
  /** Wait after a failed request, in milliseconds. Defaults to 30,000. Maximum 1 hour. */
  retryDelayMs?: number;
}

export interface WebhookDispatchResult {
  delivered: number;
  status: "drained" | "busy" | "retry_scheduled" | "lease_lost" | "limit_reached";
}

export interface WebhookDispatcher {
  /** Creates the cursor if absent. Initializing an existing consumer preserves its progress. */
  initialize(input: WebhookConsumer & { start: "beginning" | "latest" }): Promise<void>;
  /** Sends up to limit events sequentially. Defaults to 20, maximum 100. */
  dispatch(input: WebhookDestination & { limit?: number }): Promise<WebhookDispatchResult>;
}

export type WebhookErrorCode = "invalid_input" | "storage_failed" | "cursor_missing" | "outbox_gap";

export class WebhookError extends Error {
  readonly code: WebhookErrorCode;
  override readonly name = "WebhookError";

  constructor(code: WebhookErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
