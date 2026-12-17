import type { Doc } from "yjs";
import {
  bindDocumentToRoom,
  resolveAcknowledgementTimeout,
  startRoomConnection,
} from "./connection.ts";
import type {
  FormRoomConnection,
  FormRoomConnectionOptions,
  FormRoomConnectionStatus,
} from "./connection.ts";
import { acknowledgementTimeoutCode, grantExpiredCode } from "./protocol.ts";
import { createPresenceStore } from "./presence.ts";

export interface ReconnectFormRoomOptions extends FormRoomConnectionOptions {
  /** Durable Object ID supplied by the authorized host for this draft generation. */
  readonly roomId: string;
  /** Open an authorized socket to the same room. Return null if access is denied. */
  readonly openSocket: (signal: AbortSignal) => WebSocket | null | Promise<WebSocket | null>;
  readonly retryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly maxRetries?: number;
  /** Time allowed to obtain the socket and complete its first sync. */
  readonly handshakeTimeoutMs?: number;
}

interface Attempt {
  readonly abort: AbortController;
  timeout?: ReturnType<typeof setTimeout>;
  disposeSocket?: () => void;
}

const retryableCloseCodes = new Set([
  1001,
  1006,
  1011,
  1012,
  1013,
  grantExpiredCode,
  acknowledgementTimeoutCode,
  4011,
]);

function validateOptions(
  delay: number,
  maxDelay: number,
  maxRetries: number,
  timeout: number,
): void {
  for (const milliseconds of [delay, maxDelay, timeout]) {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 60_000) {
      throw new RangeError("Forms room timer values must be between 1 and 60000 milliseconds.");
    }
  }
  if (delay > maxDelay || !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 30) {
    throw new RangeError("Invalid Forms room retry limits.");
  }
}

/** Keep syncing one local document through bounded connection retries. */
export function connectFormRoomWithRetry(
  doc: Doc,
  options: ReconnectFormRoomOptions,
): FormRoomConnection {
  const {
    roomId,
    openSocket,
    retryDelayMs = 300,
    maxRetryDelayMs = 10_000,
    maxRetries = 8,
    handshakeTimeoutMs = 15_000,
  } = options;
  validateOptions(retryDelayMs, maxRetryDelayMs, maxRetries, handshakeTimeoutMs);
  const acknowledgementTimeoutMs = resolveAcknowledgementTimeout(options.acknowledgementTimeoutMs);
  bindDocumentToRoom(doc, roomId);

  const listeners = new Set<() => void>();
  const presence = createPresenceStore();
  let status: FormRoomConnectionStatus = "connecting";
  let retries = 0;
  let attempt: Attempt | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function transition(next: FormRoomConnectionStatus): void {
    if (status === next) return;
    status = next;
    for (const listener of listeners) listener();
  }

  function disposeAttempt(): void {
    const active = attempt;
    attempt = undefined;
    if (!active) return;

    if (active.timeout !== undefined) clearTimeout(active.timeout);
    active.abort.abort();
    active.disposeSocket?.();
    presence.clear();
  }

  function stop(): void {
    stopped = true;
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    disposeAttempt();
    transition("disconnected");
  }

  function retry(): void {
    disposeAttempt();
    if (stopped) return;
    if (retries >= maxRetries) {
      stop();
      return;
    }

    const ceiling = Math.min(maxRetryDelayMs, retryDelayMs * 2 ** retries);
    const delay = Math.ceil(ceiling * (0.5 + Math.random() / 2));
    retries += 1;
    retryTimer = setTimeout(() => void start(), delay);
    transition("reconnecting");
  }

  function attach(active: Attempt, socket: WebSocket): void {
    if (socket.readyState > 1) {
      retry();
      return;
    }

    function onClose(event: CloseEvent): void {
      if (attempt !== active) return;
      if (retryableCloseCodes.has(event.code)) retry();
      else stop();
    }

    socket.addEventListener("close", onClose);
    const connection = startRoomConnection(
      doc,
      socket,
      roomId,
      acknowledgementTimeoutMs,
      options.protocolVersion,
      () => {
        if (attempt === active) retry();
      },
    );
    function reflectConnection(): void {
      if (attempt !== active) return;
      const current = connection.getStatus();
      // Wait for the close code before deciding whether to reconnect.
      if (current === "disconnected") return;
      if (current === "synced") {
        if (active.timeout !== undefined) clearTimeout(active.timeout);
        retries = 0;
      }
      transition(current);
    }

    const unsubscribe = connection.subscribe(reflectConnection);
    const unsubscribePresence = connection.subscribePresence(() => {
      if (attempt === active) presence.update(connection.getPresence());
    });
    active.disposeSocket = () => {
      unsubscribe();
      unsubscribePresence();
      socket.removeEventListener("close", onClose);
      connection.disconnect();
    };
    reflectConnection();
  }

  async function start(): Promise<void> {
    if (stopped) return;

    const active: Attempt = { abort: new AbortController() };
    attempt = active;
    active.timeout = setTimeout(() => {
      if (attempt === active) retry();
    }, handshakeTimeoutMs);
    transition("connecting");

    try {
      const socket = await openSocket(active.abort.signal);
      if (attempt !== active) {
        if (socket && socket.readyState < 2) socket.close();
        return;
      }
      if (!socket) {
        stop();
        return;
      }
      attach(active, socket);
    } catch {
      if (attempt === active) retry();
    }
  }

  void start();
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
    disconnect: stop,
  };
}
