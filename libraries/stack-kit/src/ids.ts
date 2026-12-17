import { invalidInput } from "./errors.ts";

/** Why {@link validateId} rejected a value. */
export type IdRejection =
  | "not_string"
  | "empty"
  | "too_long"
  | "malformed_unicode"
  | "control_character";

/** The details an ID failure reports: the field path and the rejection reason. */
export interface InvalidIdIssue {
  readonly path: string;
  readonly reason: IdRejection;
}

/** The longest accepted ID, in UTF-16 code units. */
export const maxIdLength = 255;

// Unicode general category Cc: C0 controls, DEL and C1 controls.
const controlCharacter = /\p{Cc}/u;

/**
 * Checks an ID against the shared rule: a string of 1–255 UTF-16 code units that is
 * well-formed (no lone surrogates) and holds no control characters. An ID that one Stack
 * library accepts is accepted by all.
 *
 * @returns `null` when the value is a valid ID, otherwise the rejection reason.
 */
export function validateId(value: unknown): IdRejection | null {
  if (typeof value !== "string") return "not_string";
  if (value.length === 0) return "empty";
  if (value.length > maxIdLength) return "too_long";
  if (!value.isWellFormed()) return "malformed_unicode";
  if (controlCharacter.test(value)) return "control_character";
  return null;
}

/**
 * Asserts that `value` is a valid ID (see {@link validateId}).
 *
 * @param field The input path reported in the error, such as `"tenantId"`.
 * @param fail Builds the error to throw, so a library throws its own
 *   `<Lib>Error("INVALID_INPUT", { details: issue })`. Defaults to a `StackError` with code
 *   `INVALID_INPUT` and details `{ path, reason }`. The rejected value is never included.
 * @example
 * ```ts
 * assertId(input.tenantId, "tenantId", (issue) =>
 *   new ApprovalsError("INVALID_INPUT", "Invalid tenant ID.", { details: { ...issue } }),
 * );
 * ```
 */
export function assertId(
  value: unknown,
  field: string,
  fail?: (issue: InvalidIdIssue) => Error,
): asserts value is string {
  const reason = validateId(value);
  if (reason === null) return;
  throw fail ? fail({ path: field, reason }) : invalidInput(field, reason);
}
