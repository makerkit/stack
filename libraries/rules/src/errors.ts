import { createErrorGuard, StackError, type ErrorGuard } from "@makerkit/stack-kit";

export type RulesErrorCode = "INVALID_INPUT" | "REVISION_MISMATCH" | "EVALUATION_FAILED";

export class RulesError extends StackError<RulesErrorCode> {
  override readonly name = "RulesError";
}

export const isRulesError: ErrorGuard<RulesError> = createErrorGuard<RulesError>("RulesError");

export function invalid(path: string, reason: string): never {
  throw new RulesError("INVALID_INPUT", "Invalid rule definition or catalog.", {
    details: { path, reason },
  });
}

export function evaluationFailed(): never {
  throw new RulesError("EVALUATION_FAILED", "Unable to evaluate this record.");
}
