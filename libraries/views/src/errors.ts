import { createErrorGuard, StackError, type ErrorGuard } from "@makerkit/stack-kit";

export type ViewsErrorCode = "INVALID_INPUT";

export class ViewsError extends StackError<ViewsErrorCode> {
  override readonly name = "ViewsError";
}

export const isViewsError: ErrorGuard<ViewsError> = createErrorGuard<ViewsError>("ViewsError");

export function invalid(path: string, reason: string): never {
  throw new ViewsError("INVALID_INPUT", `Invalid ${path}.`, { details: { path, reason } });
}
