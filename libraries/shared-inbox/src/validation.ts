import { assertId } from "@makerkit/stack-kit";
import { invalidInput } from "./errors.ts";
import type { InboxActor } from "./index.ts";

export const fail = (issue: { path: string; reason: string }) =>
  invalidInput(issue.path, issue.reason);

export function assertActor(actor: InboxActor): void {
  assertId(actor.conversationId, "conversationId", fail);
  assertId(actor.actorId, "actorId", fail);
}

export function assertRevision(value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalidInput(path, "not_revision");
  }
}

export function assertObject(value: unknown, path: string): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidInput(path, "not_object");
  }
}

export function isUtcTime(value: unknown): boolean {
  if (typeof value !== "string" || value.length !== 24 || value.startsWith("0000")) return false;
  const time = new Date(value);
  return Number.isFinite(time.getTime()) && time.toISOString() === value;
}
