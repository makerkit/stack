import { applyFormsUpdate } from "@makerkit/forms-yjs";
import { Doc, encodeStateAsUpdate } from "yjs";
import { bindDocumentToRoom } from "./connection.ts";
import { roomPayloadLimit } from "./protocol.ts";

export interface LocalRoomSnapshot {
  readonly formatVersion: 1;
  readonly roomId: string;
  readonly key: string;
  readonly expiresAt: number;
  readonly update: Uint8Array;
}

export interface LocalRoomOptions {
  /** A unique opaque key per authorized editor, room generation and editing attempt. */
  readonly key: string;
  readonly roomId: string;
  readonly ttlMs: number;
  readonly storage: {
    read(key: string): LocalRoomSnapshot | null;
    write(key: string, snapshot: LocalRoomSnapshot): void;
    remove(key: string): void;
  };
  readonly onError: (reason: "too_large" | "storage") => void;
}

export type LocalFormRoom =
  | {
      readonly kind: "blocked";
      readonly reason: "mismatch" | "invalid" | "storage" | "unsupported";
    }
  | {
      readonly kind: "ready";
      readonly doc: Doc;
      readonly source: "fresh" | "restored" | "expired";
      /** Disconnect the socket first. Drop the durable snapshot on revocation or retirement. */
      close(options?: { readonly erase?: boolean }): void;
    };

/** Restore into an isolated document. Never merge an invalid snapshot into a live room. */
export function openLocalFormRoom(options: LocalRoomOptions): LocalFormRoom {
  const { storage, key, roomId, ttlMs } = options;
  const now = Date.now();
  if (
    !key ||
    !/^[0-9a-f]{64}$/.test(roomId) ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < 1 ||
    ttlMs > Number.MAX_SAFE_INTEGER - now
  )
    return { kind: "blocked", reason: "invalid" };
  let previous: LocalRoomSnapshot | null;
  let source: "fresh" | "restored" | "expired" = "fresh";
  try {
    previous = storage.read(key);
    if (previous !== null) {
      if (previous.formatVersion !== 1) return { kind: "blocked", reason: "unsupported" };
      if (previous.key !== key || previous.roomId !== roomId)
        return { kind: "blocked", reason: "mismatch" };
      if (!Number.isSafeInteger(previous.expiresAt)) return { kind: "blocked", reason: "invalid" };
      if (previous.expiresAt <= now) {
        storage.remove(key);
        previous = null;
        source = "expired";
      }
    }
  } catch {
    return { kind: "blocked", reason: "storage" };
  }
  const doc = new Doc();
  bindDocumentToRoom(doc, roomId);
  if (previous !== null) {
    try {
      const { update } = previous;
      if (
        !(update instanceof Uint8Array) ||
        update.byteLength > roomPayloadLimit ||
        applyFormsUpdate(doc, update).status !== "applied"
      ) {
        doc.destroy();
        return { kind: "blocked", reason: "invalid" };
      }
    } catch {
      doc.destroy();
      return { kind: "blocked", reason: "invalid" };
    }
    source = "restored";
  }
  function persist() {
    try {
      const update = encodeStateAsUpdate(doc);
      if (update.byteLength > roomPayloadLimit) {
        queueMicrotask(() => options.onError("too_large"));
        return;
      }
      storage.write(key, { formatVersion: 1, key, roomId, update, expiresAt: Date.now() + ttlMs });
    } catch {
      queueMicrotask(() => options.onError("storage"));
    }
  }
  doc.on("update", persist);
  let closed = false;
  return {
    kind: "ready",
    source,
    doc,
    close({ erase = false } = {}) {
      if (closed) return;
      doc.off("update", persist);
      doc.destroy();
      closed = true;
      if (erase) {
        try {
          storage.remove(key);
        } catch {
          options.onError("storage");
        }
      }
    },
  };
}
