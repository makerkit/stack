import { applyUpdate, decodeUpdate, decodeUpdateV2, Skip } from "yjs";
import type { Doc, Transaction } from "yjs";

/** The map the preview release stored the definition in. This release never reads it. */
const previewMapName = "makerkit.forms.definition.v1";

/** The result of {@link applyFormsUpdate}. */
export type FormsUpdateResult =
  | { readonly status: "applied" }
  /** The update changed the preview's definition map; discard `doc`. */
  | { readonly status: "preview_map" }
  /**
   * The update depends on changes `doc` does not have, so Yjs held part of it back. Discard
   * `doc`; the sender can resend from a full sync.
   */
  | { readonly status: "incomplete" };

type SharedType = Transaction["changed"] extends Map<infer Type, unknown> ? Type : never;

function rootOf(type: SharedType): SharedType {
  let current = type;
  while (current.parent !== null) current = current.parent;
  return current;
}

type Decoded = ReturnType<typeof decodeUpdate>;
/** Clock ranges `[start, end)` per client. */
type Ranges = Map<number, Array<readonly [number, number]>>;

function add(ranges: Ranges, client: number, start: number, length: number): void {
  const list = ranges.get(client) ?? [];
  list.push([start, start + length]);
  ranges.set(client, list);
}

function structRanges({ structs }: Decoded): Ranges {
  const ranges: Ranges = new Map();
  // A Skip only marks a gap in a merged update; it carries no change.
  for (const struct of structs) {
    if (!(struct instanceof Skip)) add(ranges, struct.id.client, struct.id.clock, struct.length);
  }
  return ranges;
}

function deleteRanges({ ds }: Decoded): Ranges {
  const ranges: Ranges = new Map();
  for (const [client, deletes] of ds.clients) {
    for (const { clock, len } of deletes) add(ranges, client, clock, len);
  }
  return ranges;
}

function overlaps(left: Ranges, right: Ranges): boolean {
  for (const [client, list] of left) {
    const other = right.get(client) ?? [];
    for (const [start, end] of list) {
      if (other.some(([otherStart, otherEnd]) => start < otherEnd && otherStart < end)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Whether Yjs held back any struct or deletion of `update` because `doc` lacks what it
 * depends on. Pending state `doc` held before stays out of it, so a host document that
 * already carries some does not refuse every later update.
 */
function leftPending(doc: Doc, update: Decoded): boolean {
  const { pendingStructs, pendingDs } = doc.store;
  if (
    pendingStructs &&
    overlaps(structRanges(update), structRanges(decodeUpdateV2(pendingStructs.update)))
  ) {
    return true;
  }
  return (
    pendingDs !== null && overlaps(deleteRanges(update), deleteRanges(decodeUpdateV2(pendingDs)))
  );
}

/**
 * Applies a Yjs update to `doc` and reports whether it changed the preview's
 * `makerkit.forms.definition.v1` map. A browser still running the preview bundle writes
 * there, and this release never reads it: a room that persisted and broadcast such an
 * update would acknowledge edits nobody can see. Rooms should refuse a `preview_map`
 * update and discard `doc`, which it has already changed. Other shared types the
 * application keeps in the same document are applied as usual.
 *
 * An update that cannot integrate yet is `incomplete`. Refuse it the same way only when
 * every sender sends causally complete updates, as the `@makerkit/forms-yjs-cloudflare`
 * client does; see the README.
 */
export function applyFormsUpdate(doc: Doc, update: Uint8Array): FormsUpdateResult {
  let touchesPreviewMap = false;
  const inspect = (transaction: Transaction) => {
    // Yjs registers the root when it integrates the first item that names it.
    const previewMap = doc.share.get(previewMapName);
    if (previewMap === undefined) return;

    for (const type of transaction.changed.keys()) {
      if (Object.is(rootOf(type), previewMap)) touchesPreviewMap = true;
    }
  };

  doc.on("afterTransaction", inspect);
  try {
    applyUpdate(doc, update);
  } finally {
    doc.off("afterTransaction", inspect);
  }
  if (touchesPreviewMap) return { status: "preview_map" };
  // Yjs keeps structs whose dependencies are missing, and deletions of unknown items,
  // pending and encodes them into every later snapshot. A pending struct's parent may
  // itself be missing, so its root cannot be checked until it integrates, possibly into the
  // preview map. Refuse an update that leaves any of its own changes pending.
  if (leftPending(doc, decodeUpdate(update))) return { status: "incomplete" };
  return { status: "applied" };
}
