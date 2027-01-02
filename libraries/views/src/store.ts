import { assertId } from "@makerkit/stack-kit";
import type { QueryOptions, Definition } from "./index.ts";
import { validateDefinition } from "./validate.ts";
import { invalid } from "./errors.ts";

export interface SavedView {
  tenantId: string;
  id: string;
  ownerId: string;
  revision: number;
  readers: readonly string[];
  definition: Definition;
}
/** Bind both operations to one authorized transaction. A null expected revision means insert only. */
export interface ViewStore {
  load: (tenantId: string, id: string) => Promise<SavedView | null>;
  compareAndSet: (expected: number | null, next: SavedView) => Promise<boolean>;
}
export function savedViews(
  store: ViewStore,
  scope: {
    tenantId: string;
    actorId: string;
    options: QueryOptions;
    mayShare?: (readerId: string) => Promise<boolean>;
  },
) {
  const { tenantId, actorId, options } = scope;
  const key = (v: string) => assertId(v, "view", () => invalid("view", "id"));
  key(tenantId);
  key(actorId);
  async function current(id: string) {
    key(id);
    const row = await store.load(tenantId, id);
    if (
      row &&
      (row.tenantId !== tenantId ||
        row.id !== id ||
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1 ||
        !Array.isArray(row.readers))
    )
      invalid("store", "scope");
    return row;
  }
  return {
    async open(id: string): Promise<SavedView | null> {
      const row = await current(id);
      if (!row || (row.ownerId !== actorId && !row.readers.includes(actorId))) return null;
      return {
        ...row,
        readers: row.ownerId === actorId ? [...row.readers] : [],
        definition: validateDefinition(row.definition, options),
      };
    },
    async save(input: {
      id: string;
      expectedRevision: number | null;
      definition: unknown;
      readers?: readonly string[];
    }) {
      const { id, expectedRevision } = input;
      const row = await current(id);
      if (
        (row && row.ownerId !== actorId) ||
        (row?.revision ?? null) !== expectedRevision ||
        expectedRevision === Number.MAX_SAFE_INTEGER
      )
        invalid("view", "conflict");
      const readers = input.readers ?? row?.readers ?? [];
      if (
        !Array.isArray(readers) ||
        readers.length > 100 ||
        new Set(readers).size !== readers.length
      )
        invalid("readers", "invalid");
      const snapshot = Array.from(readers);
      const definition = validateDefinition(input.definition, options);
      for (const reader of snapshot) {
        key(reader);
        if (reader === actorId || !scope.mayShare || (await scope.mayShare(reader)) !== true)
          invalid("reader", "unavailable");
      }
      const revision = (expectedRevision ?? 0) + 1;
      if (
        (await store.compareAndSet(expectedRevision, {
          id,
          ownerId: actorId,
          tenantId,
          revision,
          definition,
          readers: snapshot,
        })) !== true
      )
        invalid("view", "conflict");
      return revision;
    },
  };
}
