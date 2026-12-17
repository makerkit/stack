import assert from "node:assert/strict";
import { createYjsFormDraft } from "@makerkit/forms-yjs";
import { Doc } from "yjs";
import {
  openLocalFormRoom,
  formRoomProtocolVersion,
  connectFormRoom,
  connectFormRoomWithRetry,
} from "../dist/client.mjs";
import { editorSocket, until } from "./room-fixture.mjs";

async function initializeRoom(worker, room) {
  const response = await worker.dispatchFetch(`http://fixture/initialize?room=${room}`, {
    method: "POST",
    body: JSON.stringify({
      formatVersion: 1,
      fields: [{ id: "name", type: "text", label: "Name" }],
    }),
  });
  assert.equal((await response.json()).ok, true);
}

function dropLaterAcknowledgements(socket) {
  const facade = new EventTarget();
  let acknowledgedInitialSync = false;
  // A half-open socket can suppress both the update acknowledgement and the close event.
  socket.addEventListener("open", () => facade.dispatchEvent(new Event("open")));
  socket.addEventListener("error", () => facade.dispatchEvent(new Event("error")));
  socket.addEventListener("message", ({ data }) => {
    if (new Uint8Array(data)[0] === 3) {
      if (acknowledgedInitialSync) return;
      acknowledgedInitialSync = true;
    }
    facade.dispatchEvent(new MessageEvent("message", { data }));
  });
  Object.defineProperties(facade, {
    readyState: { get: () => socket.readyState },
    binaryType: {
      set(type) {
        socket.binaryType = type;
      },
    },
  });
  facade.send = (data) => socket.send(data);
  facade.close = (code, reason) => socket.close(code, reason);
  return facade;
}

export async function checkUnacknowledgedWrites(worker) {
  const room = "acknowledgement-timeout";
  await initializeRoom(worker, room);
  const roomId = await (await worker.dispatchFetch(`http://fixture/room-id?room=${room}`)).json();
  const doc = new Doc();
  const draft = createYjsFormDraft(doc);
  const address = await worker.ready;
  let attempts = 0;
  const connection = connectFormRoomWithRetry(doc, {
    roomId,
    acknowledgementTimeoutMs: 400,
    retryDelayMs: 10,
    openSocket() {
      attempts += 1;
      const socket = editorSocket(address, "stalled-author", undefined, room);
      return attempts === 1 ? dropLaterAcknowledgements(socket) : socket;
    },
  });
  try {
    await until(
      () => connection.getStatus() === "synced",
      "The initial write should be acknowledged.",
    );

    for (const label of ["Written without acknowledgement", "Queued while waiting"]) {
      const edit = draft.updateDefinition(() => ({
        formatVersion: 1,
        fields: [{ id: "name", type: "text", label }],
      }));
      assert.equal(edit.ok, true);
    }
    assert.equal(connection.getStatus(), "syncing");
    await until(
      () => attempts === 2 && connection.getStatus() === "synced",
      "A missing acknowledgement should reconnect even without a close event.",
    );
    const snapshot = await (await worker.dispatchFetch(`http://fixture/?room=${room}`)).json();
    assert.equal(snapshot.sequence, 3);
    assert.equal(snapshot.definition.fields[0].label, "Queued while waiting");
  } finally {
    connection.disconnect();
    doc.destroy();
  }
}

export async function checkExpiredCapacity(worker) {
  const room = "expired-capacity";
  await initializeRoom(worker, room);
  const sockets = [];
  const join = (author) =>
    worker.dispatchFetch(`http://fixture/join?room=${room}&author=${author}`, {
      headers: { Upgrade: "websocket" },
    });
  const accept = (response) => {
    assert.equal(response.status, 101);
    assert.ok(response.webSocket);
    response.webSocket.accept();
    sockets.push(response.webSocket);
  };
  try {
    for (let count = 0; count < 128; count++) accept(await join("idle-author"));
    assert.equal((await join("fresh-author")).status, 503);

    const expired = await worker.dispatchFetch(
      `http://fixture/expire-grants?room=${room}&author=idle-author`,
    );
    assert.equal(await expired.json(), 128);
    accept(await join("fresh-author"));
  } finally {
    for (const socket of sockets) {
      if (socket.readyState < 2) socket.close();
    }
  }
}

export async function checkRoomRollover(worker) {
  const room = "rollover-source";
  const nextRoom = "rollover-destination";
  await initializeRoom(worker, room);
  const address = await worker.ready;
  const roomId = await (await worker.dispatchFetch(`http://fixture/room-id?room=${room}`)).json();
  const doc = new Doc();
  const draft = createYjsFormDraft(doc);
  const socket = editorSocket(address, "rollover-author", undefined, room);
  const connection = connectFormRoom(doc, socket, roomId);
  let closeCode;
  socket.addEventListener("close", (event) => {
    closeCode = event.code;
  });
  try {
    await until(() => connection.getStatus() === "synced", "The source room should sync.");
    // Exercise a large encoded Yjs document whose Forms definition is still small.
    doc.getText("fixture-history").insert(0, "x".repeat(400 * 1024));
    await until(() => connection.getStatus() === "synced", "The source should store its history.");
    const capacity = await (
      await worker.dispatchFetch(`http://fixture/capacity?room=${room}`)
    ).json();
    assert.ok(capacity.snapshotBytes > 400 * 1024 && capacity.snapshotBytes < capacity.limitBytes);

    const reviewed = await (await worker.dispatchFetch(`http://fixture/?room=${room}`)).json();
    assert.equal(
      draft.updateDefinition(() => ({
        formatVersion: 1,
        fields: [{ id: "name", type: "text", label: "Reviewed name" }],
      })).ok,
      true,
    );
    await until(() => connection.getStatus() === "synced", "The later edit should be stored.");

    const seal = (sequence) => `http://fixture/seal?room=${room}&sequence=${sequence}`;
    const stale = await (
      await worker.dispatchFetch(seal(reviewed.sequence), { method: "POST" })
    ).json();
    assert.deepEqual(stale, { kind: "changed", sequence: reviewed.sequence + 1 });
    const sealUrl = seal(stale.sequence);
    const sealed = await (await worker.dispatchFetch(sealUrl, { method: "POST" })).json();
    assert.equal(sealed.kind, "sealed");
    assert.equal(sealed.definition.fields[0].label, "Reviewed name");
    await until(() => closeCode !== undefined, "The old room should close its socket.");
    assert.equal(closeCode, 4005);

    const initialized = await worker.dispatchFetch(`http://fixture/initialize?room=${nextRoom}`, {
      method: "POST",
      body: JSON.stringify(sealed.definition),
    });
    assert.equal((await initialized.json()).ok, true);
    const next = await (await worker.dispatchFetch(`http://fixture/?room=${nextRoom}`)).json();
    assert.deepEqual(next, { kind: "ready", sequence: 1, definition: sealed.definition });
    const nextCapacity = await (
      await worker.dispatchFetch(`http://fixture/capacity?room=${nextRoom}`)
    ).json();
    assert.ok(nextCapacity.snapshotBytes < 1024);
    const nextDoc = new Doc();
    const nextDraft = createYjsFormDraft(nextDoc);
    const nextId = await (
      await worker.dispatchFetch(`http://fixture/room-id?room=${nextRoom}`)
    ).json();
    const nextConnection = connectFormRoom(
      nextDoc,
      editorSocket(address, "rollover-author", undefined, nextRoom),
      nextId,
    );
    try {
      await until(() => nextConnection.getStatus() === "synced", "The destination should sync.");
      assert.equal(
        nextDraft.updateDefinition(() => ({
          formatVersion: 1,
          fields: [{ id: "name", type: "text", label: "Edited in the new room" }],
        })).ok,
        true,
      );
      await until(
        () => nextConnection.getStatus() === "synced",
        "New generation edits should commit.",
      );
      const updated = await (await worker.dispatchFetch(`http://fixture/?room=${nextRoom}`)).json();
      assert.equal(updated.sequence, 2);
      assert.equal(updated.definition.fields[0].label, "Edited in the new room");
    } finally {
      nextConnection.disconnect();
      nextDoc.destroy();
    }
    return {
      sealUrl,
      sealed,
      oldJoinUrl: `http://fixture/join?room=${room}&author=rollover-author`,
    };
  } finally {
    connection.disconnect();
    doc.destroy();
  }
}

export async function checkLocalRecovery(worker) {
  const room = "offline";
  await initializeRoom(worker, room);
  const address = await worker.ready;
  const roomId = await (await worker.dispatchFetch(`http://fixture/room-id?room=${room}`)).json();
  const disk = new Map();
  const options = {
    roomId,
    key: "author-edit",
    ttlMs: 60000,
    storage: {
      read: (key) => disk.get(key) ?? null,
      write: (key, value) => disk.set(key, structuredClone(value)),
      remove: (key) => disk.delete(key),
    },
    onError: (reason) => assert.fail(reason),
  };
  function connect(doc) {
    return connectFormRoomWithRetry(doc, {
      roomId,
      protocolVersion: formRoomProtocolVersion,
      openSocket: () => editorSocket(address, "offline-author", undefined, room),
    });
  }
  const first = openLocalFormRoom(options);
  assert.equal(first.source, "fresh");
  const editor = createYjsFormDraft(first.doc);
  const connection = connect(first.doc);
  try {
    await until(() => connection.getStatus() === "synced", "Versioned handshake should complete.");
  } finally {
    connection.disconnect();
  }
  const edit = editor.updateDefinition(({ definition }) => ({
    ...definition,
    fields: [{ ...definition.fields[0], label: "Offline edit" }],
  }));
  assert.equal(edit.ok, true);
  first.close();
  const saved = disk.get(options.key);
  assert.equal(openLocalFormRoom({ ...options, roomId: "1".repeat(64) }).reason, "mismatch");
  disk.set(options.key, { ...saved, formatVersion: 2 });
  assert.equal(openLocalFormRoom(options).reason, "unsupported");
  disk.set(options.key, { ...saved, update: new Uint8Array([255]) });
  assert.equal(openLocalFormRoom(options).reason, "invalid");
  disk.set(options.key, saved);
  const restored = openLocalFormRoom(options);
  assert.equal(restored.source, "restored");
  const next = connect(restored.doc);
  try {
    await until(() => next.getStatus() === "synced", "Reloaded changes should be acknowledged.");
    const snapshot = await (await worker.dispatchFetch(`http://fixture/?room=${room}`)).json();
    assert.equal(snapshot.definition.fields[0].label, "Offline edit");
  } finally {
    next.disconnect();
    restored.close({ erase: true });
  }
  assert.equal(disk.size, 0);
  disk.set(options.key, { ...saved, expiresAt: 1 });
  const expired = openLocalFormRoom(options);
  assert.equal(expired.source, "expired");
  assert.equal(createYjsFormDraft(expired.doc).getSnapshot().kind, "empty");
  expired.close();
  assert.equal(disk.size, 0);
}
