import { assertIdentifier, snapshotArray, validationError } from "./validation.ts";
export function validateText(value: string, path: string) {
  if (value.includes("\u0000") || /[\uD800-\uDFFF]/u.test(value)) {
    throw validationError("invalid_text", undefined, [path]);
  }
}

/** Validate, deduplicate and sort before binding a resource set to a page. */
export function normalizeResourceIds(filter: {
  resourceId?: string;
  resourceIds?: readonly string[];
}) {
  if (filter.resourceId !== undefined)
    throw validationError("invalid_input", undefined, ["resourceIds"]);
  const ids = snapshotArray(filter.resourceIds, ["resourceIds"], (length) => {
    if (!length || length > 100) throw validationError("out_of_range", length, ["resourceIds"]);
  }).map((id, i) => {
    assertIdentifier(id, ["resourceIds", i]);
    validateText(id, "resourceIds");
    return id;
  });
  return [...new Set(ids)].sort();
}

export async function resourceFilter(ids: string[]) {
  if (ids.length === 1) return { resourceId: ids[0]! };
  // Keep a page of long identifiers within the cursor size limit.
  const bytes = new TextEncoder().encode(JSON.stringify(ids));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return { resourceIds: Array.from(new Uint8Array(digest)).join(".") };
}
