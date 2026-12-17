import { applyUpdate, encodeStateAsUpdate, encodeStateVector } from "yjs";
import type { Doc } from "yjs";
import {
  acknowledgementTimeoutCode,
  formRoomProtocolVersion,
  incompatibleProtocolCode,
  equalBytes,
  frame,
  roomMessage,
  roomMismatchCode,
  roomPayloadLimit,
} from "./protocol.ts";
import { createPresenceStore, decodePresence } from "./presence.ts";
import type { FormRoomPresenceMember } from "./presence.ts";

export type FormRoomConnectionStatus =
  | "connecting"
  | "syncing"
  | "synced"
  | "reconnecting"
  | "disconnected";

export interface FormRoomConnection {
  getStatus(): FormRoomConnectionStatus;
  subscribe(listener: () => void): () => void;
  getPresence(): readonly FormRoomPresenceMember[];
  subscribePresence(listener: () => void): () => void;
  disconnect(): void;
}

export interface FormRoomConnectionOptions {
  /** Require a version acknowledgement before exchanging any document data. */
  readonly protocolVersion?: typeof formRoomProtocolVersion;
  /** Time allowed for the room to acknowledge each sent Yjs update. Defaults to 15000 ms. */
  readonly acknowledgementTimeoutMs?: number;
}

export function resolveAcknowledgementTimeout(value = 15_000): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 60_000) {
    throw new RangeError(
      "The Forms acknowledgement timeout must be between 1 and 60000 milliseconds.",
    );
  }
  return value;
}

const documentRooms = new WeakMap<Doc, string>();

export function bindDocumentToRoom(doc: Doc, roomId: string): Uint8Array {
  if (typeof roomId !== "string" || !/^[0-9a-f]{64}$/.test(roomId)) {
    throw new TypeError("Expected the Durable Object ID for this Forms room.");
  }
  const boundRoom = documentRooms.get(doc);
  if (boundRoom !== undefined && boundRoom !== roomId) {
    throw new TypeError("Use a separate Yjs document for each Forms room.");
  }
  documentRooms.set(doc, roomId);
  return new TextEncoder().encode(roomId);
}

/** Connect a Yjs document to the expected Durable Object using an authorized WebSocket. */
export function connectFormRoom(
  doc: Doc,
  socket: WebSocket,
  roomId: string,
  options: FormRoomConnectionOptions = {},
): FormRoomConnection {
  return startRoomConnection(
    doc,
    socket,
    roomId,
    resolveAcknowledgementTimeout(options.acknowledgementTimeoutMs),
    options.protocolVersion,
  );
}

export function startRoomConnection(
  doc: Doc,
  socket: WebSocket,
  roomId: string,
  timeoutMs: number,
  protocolVersion?: typeof formRoomProtocolVersion,
  onAcknowledgementTimeout?: () => void,
): FormRoomConnection {
  const expectedRoom = bindDocumentToRoom(doc, roomId);
  const versioned = protocolVersion !== undefined;
  const binding = versioned ? frame(protocolVersion, expectedRoom) : expectedRoom;
  const bindType = versioned ? roomMessage.bindVersion : roomMessage.bindRoom;
  const origin = Symbol("forms room");
  const listeners = new Set<() => void>();
  const presence = createPresenceStore();
  let status: FormRoomConnectionStatus = "connecting";
  let roomVerified = false;
  let awaitingVector = true;
  let pending = false;
  let moreEdits = false;
  let pendingAcknowledgement: ReturnType<typeof setTimeout> | undefined;
  socket.binaryType = "arraybuffer";

  function transition(next: FormRoomConnectionStatus): void {
    if (status === next) return;
    status = next;
    for (const listener of listeners) listener();
  }

  function detach(): void {
    clearAcknowledgementTimeout();
    doc.off("update", onDocumentUpdate);
    socket.removeEventListener("open", onOpen);
    socket.removeEventListener("message", onMessage);
    socket.removeEventListener("close", detach);
    socket.removeEventListener("error", detach);
    transition("disconnected");
    presence.clear();
  }

  function clearAcknowledgementTimeout(): void {
    if (pendingAcknowledgement === undefined) return;
    clearTimeout(pendingAcknowledgement);
    pendingAcknowledgement = undefined;
  }

  function close(code: number, reason: string): void {
    detach();
    if (socket.readyState < 2) socket.close(code, reason);
  }

  function send(type: number, payload: Uint8Array): void {
    if (payload.byteLength > roomPayloadLimit) {
      close(4009, "Forms update too large.");
      return;
    }
    if (socket.readyState !== 1) return;

    try {
      socket.send(frame(type, payload));
    } catch {
      close(4011, "Forms connection failed.");
    }
  }

  function sendEdit(update: Uint8Array): void {
    pending = true;
    moreEdits = false;
    pendingAcknowledgement = setTimeout(() => {
      close(acknowledgementTimeoutCode, "Forms room did not acknowledge the update.");
      // A stalled socket can also stall the WebSocket close handshake.
      onAcknowledgementTimeout?.();
    }, timeoutMs);
    transition("syncing");
    send(roomMessage.update, update);
  }

  function onDocumentUpdate(update: Uint8Array, source: unknown): void {
    if (source === origin || awaitingVector) return;
    if (pending) {
      moreEdits = true;
      return;
    }

    sendEdit(update);
  }

  function onOpen(): void {
    transition("syncing");
    send(bindType, binding);
  }

  function onMessage(event: MessageEvent): void {
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < 2) {
      close(4003, "Invalid Forms message.");
      return;
    }
    const data = new Uint8Array(event.data);
    const payload = data.subarray(1);
    try {
      if (!roomVerified) {
        if (versioned && (data[0] !== bindType || payload[0] !== formRoomProtocolVersion)) {
          close(incompatibleProtocolCode, "Unsupported Forms room protocol.");
          return;
        }
        if (data[0] !== bindType || !equalBytes(payload, binding)) {
          close(roomMismatchCode, "Forms room identity mismatch.");
          return;
        }
        roomVerified = true;
        send(roomMessage.helloWithPresence, encodeStateVector(doc));
        return;
      }
      switch (data[0]) {
        case roomMessage.presence:
          presence.update(decodePresence(payload));
          return;
        case roomMessage.update:
          applyUpdate(doc, payload, origin);
          return;
        case roomMessage.vector:
          if (!awaitingVector) break;
          awaitingVector = false;
          sendEdit(encodeStateAsUpdate(doc, payload));
          return;
        case roomMessage.acknowledged:
          if (!pending) break;
          clearAcknowledgementTimeout();
          pending = false;
          if (moreEdits) sendEdit(encodeStateAsUpdate(doc, payload));
          else transition("synced");
          return;
      }
    } catch {
      close(4003, "Invalid Forms message.");
      return;
    }
    close(4003, "Unexpected Forms message.");
  }

  doc.on("update", onDocumentUpdate);
  socket.addEventListener("open", onOpen);
  socket.addEventListener("message", onMessage);
  socket.addEventListener("close", detach);
  socket.addEventListener("error", detach);
  if (socket.readyState === 1) onOpen();
  if (socket.readyState > 1) detach();

  return {
    getStatus: () => status,
    getPresence: presence.get,
    subscribePresence: presence.subscribe,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    disconnect() {
      close(1000, "Forms editor disconnected.");
    },
  };
}
