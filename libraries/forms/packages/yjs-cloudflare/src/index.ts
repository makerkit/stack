import { DurableObject } from "cloudflare:workers";
import { isRecord } from "@makerkit/forms-core";
import type { Checked, Definition } from "@makerkit/forms-core";
import { applyFormsUpdate, createYjsFormDraft } from "@makerkit/forms-yjs";
import type { YjsFormDraftSnapshot } from "@makerkit/forms-yjs";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import {
  formRoomProtocolVersion,
  incompatibleProtocolCode,
  equalBytes,
  frame,
  grantExpiredCode,
  roomMessage,
  roomMismatchCode,
  roomPayloadLimit,
  roomSealedCode,
} from "./protocol.ts";
import { encodePresence, isRoomAuthorId, maxRoomConnections } from "./presence.ts";

const authorHeader = "x-forms-author";
const expiresHeader = "x-forms-grant-until";
const versionHeader = "x-forms-grant-version";
const maxGrantMs = 15 * 60_000;

export interface FormRoomGrant {
  readonly authorId: string;
  /** Read from the intended room before checking the author's edit permission. */
  readonly grantVersion?: number;
  /** Unix milliseconds. The grant can last up to 15 minutes. */
  readonly expiresAt: number;
}

export type FormRoomSnapshot =
  | (YjsFormDraftSnapshot & { readonly sequence: number })
  | { readonly kind: "sealed"; readonly sequence: number; readonly definition: Definition }
  | { readonly kind: "retired"; readonly sequence: number };

export type FormRoomSnapshotAtResult =
  | FormRoomSnapshot
  | { readonly kind: "changed"; readonly sequence: number };

export type FormRoomRetireResult =
  | { readonly kind: "retired"; readonly sequence: number }
  | { readonly kind: "changed"; readonly sequence: number };

export type FormRoomSealResult = Exclude<FormRoomSnapshotAtResult, { readonly kind: "ready" }>;

function validateSequence(sequence: number): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new TypeError("Expected a nonnegative Forms room sequence.");
  }
}

function isGrant(input: unknown): input is FormRoomGrant {
  if (!isRecord(input)) return false;

  const { authorId, expiresAt, grantVersion } = input;
  return (
    isRoomAuthorId(authorId) &&
    typeof expiresAt === "number" &&
    Number.isSafeInteger(expiresAt) &&
    (grantVersion === undefined ||
      (typeof grantVersion === "number" && Number.isSafeInteger(grantVersion) && grantVersion >= 0))
  );
}

function validGrant(grant: unknown): grant is FormRoomGrant {
  if (!isGrant(grant)) return false;

  const remaining = grant.expiresAt - Date.now();
  return remaining > 0 && remaining <= maxGrantMs;
}

/** Prepare an upgrade after authorizing the request in the calling Worker. */
export function formRoomUpgrade(request: Request, grant: FormRoomGrant): Request {
  if (!validGrant(grant)) {
    throw new TypeError("Expected a bounded Forms author grant.");
  }

  const headers = new Headers();
  headers.set("Upgrade", request.headers.get("Upgrade") ?? "");
  headers.set(authorHeader, grant.authorId);
  headers.set(expiresHeader, String(grant.expiresAt));
  if (grant.grantVersion !== undefined) headers.set(versionHeader, String(grant.grantVersion));
  return new Request("https://forms-room.internal/connect", { headers });
}

interface RoomSocketState extends FormRoomGrant {
  readonly joined: boolean;
  readonly presence: boolean;
}

function socketState(socket: WebSocket): RoomSocketState | undefined {
  const saved: unknown = socket.deserializeAttachment();
  if (!isRecord(saved) || !isGrant(saved)) return undefined;
  return {
    authorId: saved.authorId,
    expiresAt: saved.expiresAt,
    grantVersion: saved.grantVersion ?? 0,
    // Older socket attachments only carried a grant.
    joined: saved.joined !== false,
    presence: saved.presence === true,
  };
}

function unexpiredSocketState(socket: WebSocket): RoomSocketState | undefined {
  const saved = socketState(socket);
  if (!saved) {
    closeSocket(socket, 1008, "Author access ended.");
    return undefined;
  }
  if (saved.expiresAt <= Date.now()) {
    closeSocket(socket, grantExpiredCode, "Author grant expired.");
    return undefined;
  }
  return saved;
}

function closeSocket(socket: WebSocket, code: number, message: string): void {
  if (socket.readyState < 2) socket.close(code, message);
}

function closeEverySocket(ctx: DurableObjectState, code: number, message: string): void {
  for (const socket of ctx.getWebSockets()) closeSocket(socket, code, message);
}

/** A private, SQLite-backed Durable Object for one collaborative authoring draft. */
export class FormsYjsRoom extends DurableObject {
  #doc: Doc;
  #snapshotBytes: Uint8Array<ArrayBuffer>;
  #sequence: number;
  #sealedDefinition: Definition | undefined;
  #grantVersions = new Map<string, number>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS form_draft (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      sequence INTEGER NOT NULL,
      snapshot BLOB NOT NULL
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS author_grant_version (
      author_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0)
    )`);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS room_seal (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      definition TEXT NOT NULL
    )`);
    const stored = ctx.storage.sql
      .exec<{ sequence: number; snapshot: ArrayBuffer; sealed_definition: string | null }>(`
        SELECT draft.sequence, draft.snapshot, seal.definition AS sealed_definition
        FROM form_draft AS draft
        LEFT JOIN room_seal AS seal USING (singleton)
        WHERE draft.singleton = 1
      `)
      .toArray()[0];

    this.#doc = new Doc();
    createYjsFormDraft(this.#doc);
    this.#sequence = stored?.sequence ?? 0;
    this.#snapshotBytes = stored ? new Uint8Array(stored.snapshot) : new Uint8Array();
    if (stored?.sealed_definition) {
      this.#sealedDefinition = JSON.parse(stored.sealed_definition) as Definition;
    } else if (this.#snapshotBytes.byteLength > 0) {
      applyUpdate(this.#doc, this.#snapshotBytes);
    }
  }

  initialize(input: unknown): Checked<Definition> {
    if (this.isRetired()) throw new Error("The Forms room is retired.");
    if (this.#sequence !== 0) throw new Error("The Forms room is already initialized.");

    const candidate = new Doc();
    const checked = createYjsFormDraft(candidate).initialize(input);
    if (!checked.ok) {
      candidate.destroy();
      return checked;
    }
    const bytes = this.encodeSnapshot(candidate);
    if (!bytes) {
      candidate.destroy();
      throw new RangeError("The Forms room snapshot is too large.");
    }

    this.persist(candidate, bytes);
    return checked;
  }

  readDraft(): FormRoomSnapshot {
    if (this.isRetired()) return { kind: "retired", sequence: this.#sequence };
    if (this.#sealedDefinition) {
      return {
        kind: "sealed",
        sequence: this.#sequence,
        definition: structuredClone(this.#sealedDefinition),
      };
    }

    return { ...createYjsFormDraft(this.#doc).getSnapshot(), sequence: this.#sequence };
  }

  /** Read exactly the reviewed generation sequence, or report that it changed. */
  readDraftAt(expectedSequence: number): FormRoomSnapshotAtResult {
    validateSequence(expectedSequence);
    if (!this.isRetired() && expectedSequence !== this.#sequence) {
      return { kind: "changed", sequence: this.#sequence };
    }
    return this.readDraft();
  }

  readCapacity(): { snapshotBytes: number; limitBytes: number } {
    return { snapshotBytes: this.#snapshotBytes.byteLength, limitBytes: roomPayloadLimit };
  }

  /** Fence edits at the reviewed sequence and preserve a definition for the next generation. */
  sealForRollover(expectedSequence: number): FormRoomSealResult {
    const current = this.readDraftAt(expectedSequence);
    if (current.kind !== "ready") return current;

    this.ctx.storage.sql.exec(
      "INSERT INTO room_seal (singleton, definition) VALUES (1, ?)",
      JSON.stringify(current.definition),
    );
    this.#sealedDefinition = current.definition;
    closeEverySocket(this.ctx, roomSealedCode, "Forms room sealed for rollover.");
    return {
      kind: "sealed",
      sequence: current.sequence,
      definition: structuredClone(current.definition),
    };
  }

  /** Retire this generation. Pass the observed sequence to guard a manual action. */
  retire(expectedSequence?: number): FormRoomRetireResult {
    if (expectedSequence !== undefined) validateSequence(expectedSequence);
    if (this.isRetired()) return { kind: "retired", sequence: this.#sequence };
    if (expectedSequence !== undefined && expectedSequence !== this.#sequence) {
      return { kind: "changed", sequence: this.#sequence };
    }

    // Keep the retired marker while removing document content and author identifiers.
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM author_grant_version");
      this.ctx.storage.sql.exec("DELETE FROM room_seal");
      this.persist(new Doc(), new Uint8Array());
    });
    this.#grantVersions.clear();
    this.#sealedDefinition = undefined;
    closeEverySocket(this.ctx, 1008, "Forms room retired.");
    return { kind: "retired", sequence: this.#sequence };
  }

  private isRetired(): boolean {
    return this.#sequence > 0 && this.#snapshotBytes.byteLength === 0;
  }

  /** Read before authorizing a new upgrade. An older grant cannot cross a revocation. */
  getAuthorGrantVersion(authorId: string): number {
    if (!isRoomAuthorId(authorId)) throw new TypeError("Invalid Forms room author ID.");
    const cached = this.#grantVersions.get(authorId);
    if (cached !== undefined) return cached;

    const row = this.ctx.storage.sql
      .exec<{ version: number }>(
        "SELECT version FROM author_grant_version WHERE author_id = ?",
        authorId,
      )
      .toArray()[0];
    const version = row?.version ?? 0;
    this.rememberGrantVersion(authorId, version);
    return version;
  }

  private rememberGrantVersion(authorId: string, version: number): void {
    // Keep this cache bounded even when many different authors use a room over time.
    if (this.#grantVersions.size >= 2 * maxRoomConnections) this.#grantVersions.clear();
    this.#grantVersions.set(authorId, version);
  }

  /** Invalidate issued grants and close the author's existing sockets. */
  disconnectAuthor(authorId: string): number {
    if (!isRoomAuthorId(authorId)) throw new TypeError("Invalid Forms room author ID.");
    if (this.isRetired()) return 0;

    const version = this.ctx.storage.sql
      .exec<{ version: number }>(
        `INSERT INTO author_grant_version (author_id, version) VALUES (?, 1)
       ON CONFLICT(author_id) DO UPDATE SET version = version + 1
       RETURNING version`,
        authorId,
      )
      .one().version;
    this.rememberGrantVersion(authorId, version);
    const sockets = this.ctx.getWebSockets(authorId);
    for (const socket of sockets) closeSocket(socket, 1008, "Author access ended.");
    return sockets.length;
  }

  override async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/connect") return new Response(null, { status: 404 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 426 });
    }
    const grant = {
      authorId: request.headers.get(authorHeader),
      expiresAt: Number(request.headers.get(expiresHeader)),
      grantVersion: Number(request.headers.get(versionHeader) ?? "0"),
    };
    if (!validGrant(grant)) {
      return new Response(null, { status: 403 });
    }
    if (this.isRetired()) return new Response(null, { status: 410 });
    if (this.#sealedDefinition) return new Response(null, { status: 409 });
    if (this.#sequence === 0) return new Response(null, { status: 409 });
    if (grant.grantVersion !== this.getAuthorGrantVersion(grant.authorId)) {
      return new Response(null, { status: 403 });
    }
    const activeConnections = this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === 1 && this.activeSocketState(socket));
    if (activeConnections.length >= maxRoomConnections) return new Response(null, { status: 503 });

    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [grant.authorId]);
    pair[1].serializeAttachment({ ...grant, joined: false, presence: false });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  override webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (this.isRetired()) {
      closeSocket(socket, 1008, "Forms room retired.");
      return;
    }
    if (this.#sealedDefinition) {
      closeSocket(socket, roomSealedCode, "Forms room sealed for rollover.");
      return;
    }

    const state = this.activeSocketState(socket);
    if (!state) return;
    if (!(message instanceof ArrayBuffer) || message.byteLength < 2) {
      closeSocket(socket, 1003, "Expected a binary sync message.");
      return;
    }
    if (message.byteLength > roomPayloadLimit + 1) {
      closeSocket(socket, 1009, "Sync message too large.");
      return;
    }

    const data = new Uint8Array(message);
    const payload = data.subarray(1);
    const type = data[0];
    if ((type === roomMessage.bindRoom || type === roomMessage.bindVersion) && !state.joined) {
      const versioned = type === roomMessage.bindVersion;
      if (versioned && payload[0] !== formRoomProtocolVersion) {
        closeSocket(socket, incompatibleProtocolCode, "Unsupported Forms room protocol.");
        return;
      }
      const roomId = new TextEncoder().encode(this.ctx.id.toString());
      if (!equalBytes(versioned ? payload.subarray(1) : payload, roomId)) {
        closeSocket(socket, roomMismatchCode, "Forms room identity mismatch.");
        return;
      }
      this.send(socket, type, payload);
      return;
    }
    if (type === roomMessage.hello || type === roomMessage.helloWithPresence) {
      let difference: Uint8Array;
      try {
        difference = encodeStateAsUpdate(this.#doc, payload);
      } catch {
        closeSocket(socket, 1003, "Invalid sync state.");
        return;
      }

      this.send(socket, roomMessage.update, difference);
      this.send(socket, roomMessage.vector, encodeStateVector(this.#doc));
      const presence = type === roomMessage.helloWithPresence;
      if (!state.joined || state.presence !== presence) {
        socket.serializeAttachment({ ...state, joined: true, presence });
        this.broadcastPresence();
      }
      return;
    }
    if (type === roomMessage.update && state.joined) {
      this.applyEdit(socket, payload);
      return;
    }

    closeSocket(socket, 1003, "Unknown sync message.");
  }

  override webSocketClose(socket: WebSocket): void {
    // Some runtime configurations leave the close reply to the application.
    if (socket.readyState === 2) socket.close();
    if (socketState(socket)?.joined) this.broadcastPresence(socket);
  }

  override webSocketError(socket: WebSocket): void {
    closeSocket(socket, 1011, "Sync connection failed.");
    if (socketState(socket)?.joined) this.broadcastPresence(socket);
  }

  private broadcastPresence(excluded?: WebSocket): void {
    if (this.isRetired() || this.#sealedDefinition) return;

    const counts = new Map<string, number>();
    const peers: WebSocket[] = [];
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === excluded || peer.readyState !== 1) continue;

      const state = this.activeSocketState(peer);
      if (!state?.joined) continue;

      if (state.presence) peers.push(peer);
      counts.set(state.authorId, (counts.get(state.authorId) ?? 0) + 1);
    }
    const members = [...counts.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([authorId, connections]) => ({ authorId, connections }));
    const payload = encodePresence(members);
    for (const peer of peers) this.send(peer, roomMessage.presence, payload);
  }

  private encodeSnapshot(doc: Doc): Uint8Array<ArrayBuffer> | null {
    const bytes = new Uint8Array(encodeStateAsUpdate(doc));
    return bytes.byteLength <= roomPayloadLimit ? bytes : null;
  }

  private applyEdit(socket: WebSocket, update: Uint8Array): void {
    const candidate = new Doc();
    const draft = createYjsFormDraft(candidate);
    // Stays undefined for an invalid update; null when the result is too large.
    let bytes: Uint8Array<ArrayBuffer> | null | undefined;
    try {
      applyUpdate(candidate, this.#snapshotBytes);
      // A preview-era browser writes to the old map name; accepting it would acknowledge
      // and broadcast edits that no release editor can see.
      const applied = applyFormsUpdate(candidate, update).status === "applied";
      if (applied && draft.getSnapshot().kind !== "empty") {
        bytes = this.encodeSnapshot(candidate);
      }
    } catch {
      bytes = undefined;
    }
    if (bytes === undefined) {
      candidate.destroy();
      closeSocket(socket, 1003, "Invalid document update.");
      return;
    }
    if (bytes === null) {
      candidate.destroy();
      closeSocket(socket, 1009, "Forms room snapshot too large.");
      return;
    }

    if (equalBytes(bytes, this.#snapshotBytes)) {
      candidate.destroy();
    } else {
      this.persist(candidate, bytes);
      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== socket && socketState(peer)?.joined) {
          this.send(peer, roomMessage.update, update);
        }
      }
    }
    this.send(socket, roomMessage.acknowledged, encodeStateVector(this.#doc));
  }

  private persist(doc: Doc, bytes: Uint8Array<ArrayBuffer>): void {
    const sequence = this.#sequence + 1;
    this.ctx.storage.sql.exec(
      `INSERT INTO form_draft (singleton, sequence, snapshot) VALUES (1, ?, ?)
       ON CONFLICT(singleton) DO UPDATE SET sequence = excluded.sequence, snapshot = excluded.snapshot`,
      sequence,
      bytes.buffer,
    );

    // Durable Object storage output gates hold the broadcast until the write commits.
    this.#doc.destroy();
    this.#doc = doc;
    this.#snapshotBytes = bytes;
    this.#sequence = sequence;
  }

  private activeSocketState(socket: WebSocket): RoomSocketState | undefined {
    const state = unexpiredSocketState(socket);
    if (!state) return undefined;
    if (state.grantVersion === this.getAuthorGrantVersion(state.authorId)) return state;

    closeSocket(socket, 1008, "Author access ended.");
    return undefined;
  }

  private send(socket: WebSocket, kind: number, payload: Uint8Array): void {
    if (socket.readyState !== 1 || !this.activeSocketState(socket)) return;

    try {
      socket.send(frame(kind, payload));
    } catch {
      closeSocket(socket, 1011, "Sync connection failed.");
    }
  }
}
