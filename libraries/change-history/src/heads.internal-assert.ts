import type {
  Actor,
  ChangeHistoryClient,
  KindDefinitions,
  KindName,
  VersionedTarget,
} from "./index.ts";

/** A host record's mirrored version that disagrees with the library's head. */
export type HeadMismatch = VersionedTarget & { head: number | null };

/**
 * Test helper: throws unless every host record's mirrored version equals the library's head.
 * A mismatch means some write skipped `record()`.
 */
export async function assertHeadsMatch<K extends KindDefinitions>(
  history: ChangeHistoryClient<K>,
  actor: Actor,
  mirrors: readonly VersionedTarget<KindName<K>>[],
): Promise<void> {
  const mismatches: HeadMismatch[] = [];
  for (const mirror of mirrors) {
    const head = await history.head({ actor, target: { kind: mirror.kind, id: mirror.id } });
    if (head?.version !== mirror.version) {
      mismatches.push({
        kind: mirror.kind,
        id: mirror.id,
        version: mirror.version,
        head: head?.version ?? null,
      });
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Host versions differ from change history heads: ${JSON.stringify(mismatches)}`,
    );
  }
}
