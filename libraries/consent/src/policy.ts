import { assertId, createErrorGuard, StackError, type ErrorGuard } from "@makerkit/stack-kit";

export type ConsentErrorCode = "INVALID_INPUT" | "EVENT_CONFLICT" | "UNSUPPORTED_ISOLATION";

export class ConsentError extends StackError<ConsentErrorCode> {
  override readonly name = "ConsentError";
}

export const isConsentError: ErrorGuard<ConsentError> = createErrorGuard("ConsentError");

export interface ConsentSubject {
  tenantId: string;
  /** Opaque non-reusable identity chosen by the host. */
  subjectId: string;
}

/** An omitted axis is a wildcard for negative preferences only. */
export interface ConsentScope extends ConsentSubject {
  workspaceId?: string;
  brandId?: string;
  senderId?: string;
  channel?: string;
  purpose?: string;
  listId?: string;
}

export interface ConsentTarget extends ConsentScope {
  channel: string;
  purpose: string;
}

interface Evidence {
  eventId: string;
  evidenceId: string;
  occurredAt: Date;
}

export type ConsentChange = Evidence &
  (
    | (ConsentTarget & { action: "subscribe"; expectedRevision: number })
    | (ConsentScope & { action: "unsubscribe" | "suppress" })
    | (ConsentScope & { action: "resubscribe" | "release"; expectedRevision: number })
  );

export type ConsentEntry = ConsentScope &
  Evidence & {
    action: ConsentChange["action"];
    recordedAt: Date;
    revision: number;
    /** Late events are logged but never replace a newer preference. */
    effective: boolean;
    current: boolean;
  };

export type ConsentResult = {
  status: "recorded" | "historical" | "duplicate" | "stale" | "refused" | "erased";
  revision: number;
};

export type ConsentDecision = { revision: number } & (
  | { allowed: true; reason: "subscribed" | "unsuppressed" }
  | { allowed: false; reason: "missing" | "unsubscribed" | "suppressed" | "erased" }
);

export type ConsentMode = "opt-in" | "suppression-only";

const axes = ["workspaceId", "brandId", "senderId", "channel", "purpose", "listId"] as const;
const actions = ["subscribe", "resubscribe", "unsubscribe", "suppress", "release"];

export function invalid(path: string, reason: string): never {
  throw new ConsentError("INVALID_INPUT", "Invalid consent input.", { details: { path, reason } });
}

function id(value: unknown, path: string): string {
  assertId(value, path, ({ reason }) => invalid(path, reason));
  if (!value.trim()) invalid(path, "blank");
  return value;
}

function shape(input: object, keys: string[]) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !keys.includes(key))
  )
    invalid("input", "shape");
}

export function subject(input: ConsentSubject, options: string[] = []): ConsentSubject {
  shape(input, ["tenantId", "subjectId", ...options]);
  return { tenantId: id(input.tenantId, "tenantId"), subjectId: id(input.subjectId, "subjectId") };
}

export function revision(input: number, path: string): number {
  if (!Number.isSafeInteger(input) || input < 0) invalid(path, "revision");
  return input;
}

function scope(input: ConsentScope, keys: string[]) {
  const owner = subject(input, [...axes, ...keys]);
  const boundary: Omit<ConsentScope, keyof ConsentSubject> = {};
  for (const key of axes) {
    if (Object.hasOwn(input, key)) boundary[key] = id(input[key], key);
  }
  return { ...owner, boundary };
}

export function target(input: ConsentTarget) {
  const value = scope(input, []);
  if (!value.boundary.channel || !value.boundary.purpose) invalid("target", "missing");
  return value;
}

export function change(input: ConsentChange) {
  const value = scope(input, ["action", "eventId", "evidenceId", "occurredAt", "expectedRevision"]);
  const { action, occurredAt } = input;
  if (!actions.includes(action)) invalid("action", "unknown");
  if (action === "subscribe" && (!value.boundary.channel || !value.boundary.purpose)) {
    invalid("target", "missing");
  }
  if (
    !(occurredAt instanceof Date) ||
    !Number.isFinite(occurredAt.getTime()) ||
    occurredAt.getUTCFullYear() < 1 ||
    occurredAt.getUTCFullYear() > 9999
  ) {
    invalid("occurredAt", "invalid_time");
  }
  const negative = action === "unsubscribe" || action === "suppress";
  if (negative && Object.hasOwn(input, "expectedRevision"))
    invalid("expectedRevision", "unexpected");
  return {
    ...value,
    action,
    occurredAt: occurredAt.getTime(),
    eventId: id(input.eventId, "eventId"),
    evidenceId: id(input.evidenceId, "evidenceId"),
    expectedRevision: negative
      ? null
      : revision("expectedRevision" in input ? input.expectedRevision : -1, "expectedRevision"),
    suppression: action === "suppress" || action === "release",
  };
}

type Preference = { action: ConsentEntry["action"]; occurredAt: number };

/** Restrictive choices win ties. A delayed positive never undoes a later negative. */
export function transition(
  input: ReturnType<typeof change>,
  prior: Preference | undefined,
): "recorded" | "historical" | "refused" {
  if (input.action === "subscribe" && prior?.action === "unsubscribe") return "refused";
  if (input.action === "resubscribe" && prior?.action !== "unsubscribe") return "refused";
  if (input.action === "release" && prior?.action !== "suppress") return "refused";
  if (!prior || input.occurredAt > prior.occurredAt) return "recorded";
  if (input.occurredAt === prior.occurredAt && input.expectedRevision === null) return "recorded";
  return "historical";
}
