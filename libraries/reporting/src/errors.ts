import { createErrorGuard, StackError, type ErrorGuard } from "@makerkit/stack-kit";

export type ReportingErrorCode = "INVALID_INPUT" | "TOO_MANY_BUCKETS" | "NUMERIC_OVERFLOW";

export class ReportingError extends StackError<ReportingErrorCode> {
  override readonly name = "ReportingError";
}

export const isReportingError: ErrorGuard<ReportingError> =
  createErrorGuard<ReportingError>("ReportingError");

export function invalid(path: string, reason: string): never {
  throw new ReportingError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}

export function checkObject(input: unknown, path = "input"): void {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    invalid(path, "expected_object");
}

export const MAX_BUCKETS = 10_000;

export function tooMany(): never {
  throw new ReportingError("TOO_MANY_BUCKETS", "The series exceeds the bucket limit.");
}
