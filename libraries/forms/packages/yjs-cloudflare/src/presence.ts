import { isRecord } from "@makerkit/forms-core";

export interface FormRoomPresenceMember {
  readonly authorId: string;
  readonly connections: number;
}

export const maxRoomConnections = 128;
const emptyMembers: readonly FormRoomPresenceMember[] = Object.freeze([]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function isRoomAuthorId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

export function encodePresence(members: readonly FormRoomPresenceMember[]): Uint8Array {
  return encoder.encode(JSON.stringify(members));
}

export function decodePresence(bytes: Uint8Array): readonly FormRoomPresenceMember[] {
  const parsed: unknown = JSON.parse(decoder.decode(bytes));
  if (!Array.isArray(parsed) || parsed.length > maxRoomConnections) {
    throw new Error("Invalid Forms room presence.");
  }

  const authors = new Set<string>();
  const members: FormRoomPresenceMember[] = [];
  let totalConnections = 0;
  for (const value of parsed as unknown[]) {
    if (!isRecord(value)) throw new Error("Invalid Forms room presence member.");

    const { authorId, connections } = value;
    if (
      !isRoomAuthorId(authorId) ||
      authors.has(authorId) ||
      typeof connections !== "number" ||
      !Number.isSafeInteger(connections) ||
      connections < 1 ||
      connections > maxRoomConnections
    ) {
      throw new Error("Invalid Forms room presence member.");
    }

    authors.add(authorId);
    totalConnections += connections;
    members.push(Object.freeze({ authorId, connections }));
  }
  if (totalConnections > maxRoomConnections)
    throw new Error("Invalid Forms room connection count.");
  return Object.freeze(members);
}

export function createPresenceStore() {
  const listeners = new Set<() => void>();
  let members = emptyMembers;

  function update(next: readonly FormRoomPresenceMember[]): void {
    const unchanged =
      members.length === next.length &&
      members.every(
        ({ authorId, connections }, index) =>
          next[index]?.authorId === authorId && next[index]?.connections === connections,
      );
    if (unchanged) return;

    members = next;
    for (const listener of listeners) listener();
  }

  function subscribe(this: void, listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { get: () => members, update, subscribe, clear: () => update(emptyMembers) };
}
