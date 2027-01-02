import { assertId, createErrorGuard, StackError, type ErrorGuard } from "@makerkit/stack-kit";

export type CampaignsErrorCode =
  | "INVALID_INPUT"
  | "AUDIENCE_TOO_LARGE"
  | "INCONSISTENT_TOTAL"
  | "CONFLICT"
  | "ELIGIBILITY_TIMEOUT"
  | "TRANSACTION_REQUIRED";

export class CampaignsError extends StackError<CampaignsErrorCode> {
  override readonly name = "CampaignsError";
}

export const isCampaignsError: ErrorGuard<CampaignsError> =
  createErrorGuard<CampaignsError>("CampaignsError");

export function invalid(path: string, reason: string): never {
  throw new CampaignsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

export function checkId(value: unknown, path: string) {
  assertId(value, path, (issue) => invalid(issue.path, issue.reason));
}

export function checkCount(value: number, path: string, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid(path, "out_of_range");
}

export function checkObject(value: unknown, path: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(path, "not_object");
}
