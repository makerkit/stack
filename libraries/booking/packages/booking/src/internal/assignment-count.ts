import { validationError, type ValidationPath } from "./validation.ts";

const MAX_ASSIGNMENTS = 32;

/** Keeps slot work and storage reads bounded for all configured resource sets. */
export function assertAssignmentCount(count: number, path: ValidationPath = ["assignments"]): void {
  if (count === 0 || count > MAX_ASSIGNMENTS) {
    throw validationError("invalid_assignment_count", count, path);
  }
}
