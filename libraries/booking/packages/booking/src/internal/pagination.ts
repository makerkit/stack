import { assertInput, snapshotInput, validationError } from "./validation.ts";

/** Validated page parameters; cursors remain opaque to services. */
export interface Pagination {
  limit: number;
  cursor?: string;
}

/** Applies the service default of 50 and rejects limits outside 1..100 without clamping. */
export function validatePagination(input: unknown): Pagination {
  input = snapshotInput(input);
  assertInput(input);

  const limit = input.limit === undefined ? 50 : input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw validationError("invalid_limit", limit, ["limit"]);
  }

  const cursor = input.cursor;
  if (cursor === undefined) {
    return { limit };
  }

  // Match the adapter's encoded cursor size bound; decoding/context checks belong there.
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 16 * 1024) {
    throw validationError("invalid_cursor", cursor, ["cursor"]);
  }

  return { limit, cursor };
}
