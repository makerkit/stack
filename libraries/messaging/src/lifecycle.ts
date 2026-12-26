import type {
  MessageRoute,
  MessageRequest,
  MessageDelivery,
  MessageInput,
  MessageStatus,
  ProviderReference,
} from "./index.ts";

export type ScheduleInput = MessageRoute &
  Omit<MessageInput, "key" | keyof MessageRoute> & {
    /** Stable within tenant, recipient and subject. */
    readonly scheduleKey: string;
    readonly version: number;
  };
export type ScheduleItem = MessageRoute &
  Omit<ScheduleInput, "recipientId" | "subject" | "version" | keyof MessageRoute>;
export type ScheduleManyInput = Pick<ScheduleInput, "recipientId" | "subject" | "version"> & {
  readonly messages: readonly ScheduleItem[];
};

export interface ScheduledMessage {
  readonly status: "scheduled" | "replaced" | "duplicate";
  readonly id: string;
}
export type ScheduleResult = ScheduledMessage | { readonly status: "stale"; readonly id: string };
export type ScheduleManyResult =
  | { readonly status: "applied" | "duplicate"; readonly messages: readonly ScheduledMessage[] }
  | { readonly status: "stale"; readonly id: string };

export type ScheduleRequest = Pick<ScheduleManyInput, "recipientId" | "subject" | "version"> & {
  readonly messages: readonly (Omit<MessageRequest, "key" | "recipientId" | "subject"> & {
    readonly id: string;
    readonly scheduleKey: string;
  })[];
};

export type EligibilityDecision =
  | { action: "send" }
  | { action: "skip"; reason: string }
  | { action: "defer"; until: Date | string };

export type EligibilityCheck = (
  delivery: MessageDelivery,
  signal: AbortSignal,
) => EligibilityDecision | Promise<EligibilityDecision>;

export type ReceiptStatus = "sent" | "failed" | "delivered" | "read";
export interface ReceiptInput {
  readonly reference: ProviderReference;
  readonly status: ReceiptStatus;
}
export interface MessageReceipt {
  readonly status: ReceiptStatus;
  /** Time the transition was recorded by Messaging. */
  readonly at: string;
}

export type ReconcileInput = { readonly id: string } & (
  | { readonly status: "sent"; readonly reference: ProviderReference }
  | { readonly status: "failed"; readonly reference?: never }
);
export type ReportResult = { readonly status: "recorded" | "duplicate" | "stale" | "unmatched" };

export interface HistoryInput {
  readonly id: string;
  readonly limit?: number;
  readonly cursor?: string | null;
}
export interface MessageEvent {
  readonly type:
    | "migrated"
    | "published"
    | "checking"
    | "sending"
    | "sent"
    | "fallback"
    | "retry"
    | "failed"
    | "unknown"
    | "skipped"
    | "deferred"
    | "expired"
    | "cancelled"
    | "replaced"
    | "receipt"
    | "reconciled";
  readonly at: string;
  readonly status: MessageStatus;
  readonly attempts: number;
  readonly channel: string;
  readonly channelAttempt: number;
  readonly reason: string | null;
  readonly receipt: ReceiptStatus | null;
  readonly nextAttemptAt: string | null;
  readonly replacedById: string | null;
}
export interface HistoryPage {
  readonly items: MessageEvent[];
  readonly nextCursor: string | null;
}
