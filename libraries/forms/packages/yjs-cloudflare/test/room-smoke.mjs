import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createYjsFormDraft } from "@makerkit/forms-yjs";
import { Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { bundleRoomWorker, editorSocket, startRoomWorker, until } from "./room-fixture.mjs";
import { connectFormRoom, connectFormRoomWithRetry } from "../dist/client.mjs";
import {
  checkLocalRecovery,
  checkExpiredCapacity,
  checkRoomRollover,
  checkUnacknowledgedWrites,
} from "./room-recovery.mjs";

const temporary = await mkdtemp(join(tmpdir(), "forms-room-"));

function connect(address, author, doc, roomId) {
  return connectFormRoom(doc, editorSocket(address, author), roomId);
}

async function expectRejectedMessage(address, message, code) {
  const url = new URL("/join?author=bad-message-test", address);
  url.protocol = "ws:";
  const socket = new WebSocket(url);
  let closeCode;
  socket.addEventListener("open", () => socket.send(message), { once: true });
  socket.addEventListener(
    "close",
    (event) => {
      closeCode = event.code;
    },
    { once: true },
  );

  try {
    await until(() => closeCode !== undefined, "The room should reject the frame.");
    assert.equal(closeCode, code);
  } finally {
    if (socket.readyState < 2) socket.close();
  }
}

/** A browser on the preview bundle edits `makerkit.forms.definition.v1`, which nobody reads. */
function previewMapEdit() {
  const oldClient = new Doc();
  oldClient.getMap("makerkit.forms.definition.v1").set("root", "edited by old client");
  const update = encodeStateAsUpdate(oldClient);
  oldClient.destroy();
  return update;
}

/** The same edit, sent without the change it depends on, so it cannot integrate yet. */
function previewMapEditWithGap() {
  const oldClient = new Doc();
  const previewMap = oldClient.getMap("makerkit.forms.definition.v1");
  previewMap.set("root", "first");
  const before = encodeStateVector(oldClient);
  previewMap.set("root", "second");
  const update = encodeStateAsUpdate(oldClient, before);
  oldClient.destroy();
  return update;
}

async function checkEditRefused(address, worker, update, label) {
  const before = await (await worker.dispatchFetch("http://fixture/")).json();
  const socket = editorSocket(address, "preview-editor");
  socket.binaryType = "arraybuffer";
  const frames = [];
  let closeCode;
  socket.addEventListener("open", () => socket.send(new Uint8Array([0, 0])), { once: true });
  socket.addEventListener("message", ({ data }) => frames.push(new Uint8Array(data)[0]));
  socket.addEventListener("close", (event) => (closeCode = event.code), { once: true });
  try {
    await until(() => frames.length >= 2, "The preview editor should join the room.");
    socket.send(new Uint8Array([2, ...update]));
    await until(() => closeCode !== undefined, `The room should refuse ${label}.`);
    assert.equal(closeCode, 1003);
    assert.equal(frames.includes(3), false, `${label} must not be acknowledged.`);

    const after = await (await worker.dispatchFetch("http://fixture/")).json();
    assert.equal(after.sequence, before.sequence);
  } finally {
    if (socket.readyState < 2) socket.close();
  }
}

async function checkLegacyHandshake(address) {
  const socket = editorSocket(address, "legacy-editor");
  socket.binaryType = "arraybuffer";
  const frames = [];
  socket.addEventListener("open", () => socket.send(new Uint8Array([0, 0])), { once: true });
  socket.addEventListener("message", ({ data }) => frames.push(new Uint8Array(data)[0]));

  try {
    await until(() => frames.length >= 2, "Legacy editor should receive sync state.");
    await sleep(20);
    assert.deepEqual(frames, [2, 1]);
  } finally {
    let closed = false;
    socket.addEventListener(
      "close",
      () => {
        closed = true;
      },
      { once: true },
    );
    socket.close();
    await until(() => closed, "Legacy editor should close normally.");
  }
}

function edit(draft, patch) {
  const applied = draft.updateDefinition((snapshot) => {
    assert.equal(snapshot.kind, "ready");
    assert.equal(snapshot.definition.formatVersion, 1);
    const fields = snapshot.definition.fields.map((field) => ({ ...field, ...patch }));
    return { ...snapshot.definition, fields };
  });
  assert.equal(applied.ok, true);
}

function latestField(draft) {
  const snapshot = draft.getSnapshot();
  if (snapshot.kind !== "ready" || snapshot.definition.formatVersion !== 1) return null;
  return snapshot.definition.fields[0];
}

async function checkWrongRoomAfterReconnect(worker, roomId) {
  const wrongRoom = "wrong-generation";
  const initialized = await worker.dispatchFetch(`http://fixture/initialize?room=${wrongRoom}`, {
    method: "POST",
    body: JSON.stringify({
      formatVersion: 1,
      fields: [{ id: "unrelated", type: "text", label: "Unrelated field" }],
    }),
  });
  assert.equal((await initialized.json()).ok, true);

  const doc = new Doc();
  const draft = createYjsFormDraft(doc);
  const address = await worker.ready;
  let attempts = 0;
  let closeCode;
  const receivedOnWrongSocket = [];
  const connection = connectFormRoomWithRetry(doc, {
    roomId,
    retryDelayMs: 20,
    openSocket() {
      attempts += 1;
      if (attempts === 1) return editorSocket(address, "rerouted-author");
      const socket = editorSocket(address, "rerouted-author", undefined, wrongRoom);
      socket.addEventListener("message", (event) => receivedOnWrongSocket.push(event.data));
      socket.addEventListener("close", (event) => {
        closeCode = event.code;
      });
      return socket;
    },
  });
  const unsubscribe = connection.subscribe(() => {
    if (connection.getStatus() === "reconnecting") edit(draft, { label: "Unsent room edit" });
  });
  try {
    await until(() => connection.getStatus() === "synced", "The intended room should sync.");
    await worker.dispatchFetch("http://fixture/interrupt?author=rerouted-author");
    await until(
      () => closeCode !== undefined && connection.getStatus() === "disconnected",
      "A misrouted socket should fail the handshake and stop retries.",
    );
    assert.equal(closeCode, 4004);
    assert.equal(attempts, 2);
    assert.deepEqual(receivedOnWrongSocket, []);
    assert.equal(latestField(draft)?.label, "Unsent room edit");
    const other = await (await worker.dispatchFetch(`http://fixture/?room=${wrongRoom}`)).json();
    assert.equal(other.sequence, 1);
    assert.equal(other.definition.fields[0].label, "Unrelated field");

    const otherRoomId = await (
      await worker.dispatchFetch(`http://fixture/room-id?room=${wrongRoom}`)
    ).json();
    assert.throws(
      () => connectFormRoomWithRetry(doc, { roomId: otherRoomId, openSocket: () => null }),
      /separate Yjs document/,
    );
  } finally {
    unsubscribe();
    connection.disconnect();
    doc.destroy();
  }
}

const code = await bundleRoomWorker();
const docA = new Doc();
const docB = new Doc();
const editorA = createYjsFormDraft(docA);
const editorB = createYjsFormDraft(docB);
let worker = startRoomWorker(code, temporary);
const connections = [];
try {
  assert.equal((await worker.dispatchFetch("http://fixture/join")).status, 403);
  const initialized = await worker.dispatchFetch("http://fixture/initialize", {
    method: "POST",
    body: JSON.stringify({
      formatVersion: 1,
      fields: [{ id: "name", type: "text", label: "Name" }],
    }),
  });
  assert.equal((await initialized.json()).ok, true);

  const address = await worker.ready;
  const roomId = await (await worker.dispatchFetch("http://fixture/room-id")).json();
  await checkLegacyHandshake(address);
  await expectRejectedMessage(
    address,
    new Uint8Array([7, 99, ...new TextEncoder().encode(roomId)]),
    4006,
  );
  await checkLocalRecovery(worker);
  await checkEditRefused(address, worker, previewMapEdit(), "the preview edit");
  await checkEditRefused(address, worker, previewMapEditWithGap(), "an edit with a gap");
  await expectRejectedMessage(address, new Uint8Array([2, 255]), 1003);
  await expectRejectedMessage(address, new Uint8Array(512 * 1024 + 2), 1009);
  const authorA = connect(address, "author-a", docA, roomId);
  let authorBConnections = 0;
  const authorB = connectFormRoomWithRetry(docB, {
    roomId,
    retryDelayMs: 10,
    openSocket() {
      authorBConnections += 1;
      return editorSocket(address, "author-b");
    },
  });
  connections.push(authorA, authorB);

  await until(
    () => authorA.getStatus() === "synced" && authorB.getStatus() === "synced",
    "Both editors should complete the initial state-vector handshake.",
  );

  const initialPresence = [
    { authorId: "author-a", connections: 1 },
    { authorId: "author-b", connections: 1 },
  ];
  await until(
    () => authorA.getPresence().length === 2 && authorB.getPresence().length === 2,
    "Both editors should receive the author roster.",
  );
  assert.deepEqual(authorA.getPresence(), initialPresence);
  assert.deepEqual(authorB.getPresence(), initialPresence);

  const authorATab = new Doc();
  try {
    const updates = [];
    const unsubscribePresence = authorB.subscribePresence(() =>
      updates.push(authorB.getPresence()),
    );
    const extra = connect(address, "author-a", authorATab, roomId);
    connections.push(extra);
    await until(
      () => authorB.getPresence()[0]?.connections === 2,
      "A second tab should join as another connection for the same author.",
    );
    assert.deepEqual(authorB.getPresence(), [
      { authorId: "author-a", connections: 2 },
      { authorId: "author-b", connections: 1 },
    ]);
    extra.disconnect();
    await until(
      () => authorB.getPresence()[0]?.connections === 1,
      "Closing one tab should leave the author online.",
    );
    unsubscribePresence();
    assert.equal(updates.length, 2);

    const unchanged = await (await worker.dispatchFetch("http://fixture/")).json();
    assert.equal(unchanged.sequence, 1);
    assert.equal(Object.hasOwn(unchanged, "presence"), false);
  } finally {
    authorATab.destroy();
  }

  edit(editorA, { label: "Full name" });
  edit(editorA, { label: "Registered name" });
  edit(editorB, { required: true });
  await until(
    () =>
      latestField(editorA)?.required === true && latestField(editorB)?.label === "Registered name",
    "Connected editors should see both updates.",
  );

  const grantVersionUrl = "http://fixture/grant-version?author=author-b";
  const oldGrantVersion = await (await worker.dispatchFetch(grantVersionUrl)).json();
  assert.equal(oldGrantVersion, 0);
  const delayedUpgrade = (version) =>
    worker.dispatchFetch(`http://fixture/join?author=author-b&grantVersion=${version}`, {
      headers: { Upgrade: "websocket" },
    });
  const disconnectResponse = await worker.dispatchFetch(
    "http://fixture/disconnect?author=author-b",
  );
  assert.equal(await disconnectResponse.json(), 1);
  assert.equal((await delayedUpgrade(oldGrantVersion)).status, 403);
  assert.equal((await delayedUpgrade("legacy")).status, 403);
  await until(() => authorB.getStatus() === "disconnected", "Revoked author should disconnect.");
  await until(() => authorA.getPresence().length === 1, "Revoked author should leave the roster.");
  assert.deepEqual(authorA.getPresence(), [{ authorId: "author-a", connections: 1 }]);
  assert.deepEqual(authorB.getPresence(), []);
  await sleep(30);
  assert.equal(authorBConnections, 1);

  await until(() => authorA.getStatus() === "synced", "An acknowledged write should be durable.");
  await worker.dispose();
  worker = startRoomWorker(code, temporary);
  assert.equal(await (await worker.dispatchFetch(grantVersionUrl)).json(), 1);
  assert.equal((await delayedUpgrade(oldGrantVersion)).status, 403);
  const reauthorized = await delayedUpgrade(1);
  assert.equal(reauthorized.status, 101);
  reauthorized.webSocket.accept();
  reauthorized.webSocket.close();
  const afterRestart = await worker.dispatchFetch("http://fixture/");
  const snapshot = await afterRestart.json();
  assert.equal(snapshot.sequence, 4);
  assert.deepEqual(snapshot.definition.fields, [
    { id: "name", type: "text", label: "Registered name", required: true },
  ]);
  assert.deepEqual(await (await worker.dispatchFetch("http://fixture/?room=other")).json(), {
    kind: "empty",
    sequence: 0,
  });

  edit(editorA, { label: "Respondent name" });
  const reconnected = connect(await worker.ready, "author-a", docA, roomId);
  connections.push(reconnected);
  await until(
    () => reconnected.getStatus() === "synced",
    "Offline edits should sync on reconnect.",
  );
  const synced = await (await worker.dispatchFetch("http://fixture/")).json();
  assert.equal(synced.sequence, 5);
  assert.equal(synced.definition.fields[0].label, "Respondent name");
  let socketsOpened = 0;
  const reopenedAddress = await worker.ready;
  const reconnecting = connectFormRoomWithRetry(docB, {
    roomId,
    retryDelayMs: 50,
    maxRetryDelayMs: 100,
    openSocket() {
      socketsOpened += 1;
      const grantMs = socketsOpened === 1 ? 600 : undefined;
      return editorSocket(reopenedAddress, "author-c", grantMs);
    },
  });
  connections.push(reconnecting);
  await until(() => reconnecting.getStatus() === "synced", "Retrying editor should sync.");
  await sleep(650);
  edit(editorB, { label: "After grant renewal" });
  await until(
    () =>
      socketsOpened === 2 &&
      reconnecting.getStatus() === "synced" &&
      latestField(editorA)?.label === "After grant renewal",
    "An expired grant should reopen the socket and sync the unsent edit.",
  );
  assert.equal(latestField(editorA)?.label, "After grant renewal");

  let editedOffline = false;
  const unsubscribe = reconnecting.subscribe(() => {
    if (reconnecting.getStatus() !== "reconnecting" || editedOffline) return;
    editedOffline = true;
    edit(editorB, { label: "Offline edit" });
  });
  const interrupted = await worker.dispatchFetch("http://fixture/interrupt?author=author-c");
  assert.equal(interrupted.status, 204);
  await until(
    () =>
      socketsOpened === 3 &&
      reconnecting.getStatus() === "synced" &&
      latestField(editorA)?.label === "Offline edit",
    "Automatic reconnect should resume the same document.",
  );
  unsubscribe();
  assert.equal(editedOffline, true);

  const stalledAttempts = [];
  const stalled = connectFormRoomWithRetry(docB, {
    roomId,
    retryDelayMs: 1,
    maxRetries: 1,
    handshakeTimeoutMs: 20,
    openSocket(signal) {
      stalledAttempts.push(signal);
      return new Promise(() => {});
    },
  });
  connections.push(stalled);
  await until(
    () => stalled.getStatus() === "disconnected",
    "A stuck socket factory should stop after the retry budget is exhausted.",
  );
  assert.equal(stalledAttempts.length, 2);
  assert.ok(stalledAttempts.every((signal) => signal.aborted));
  await checkWrongRoomAfterReconnect(worker, roomId);
  await checkUnacknowledgedWrites(worker);
  await checkExpiredCapacity(worker);
  const rollover = await checkRoomRollover(worker);

  const renamed = editorA.renameId(["fields", "0"], "legalName");
  assert.equal(renamed.ok, true);
  edit(editorB, { label: "Legal name" });
  await until(
    () =>
      latestField(editorA)?.label === "Legal name" &&
      latestField(editorB)?.id === "legalName" &&
      reconnected.getStatus() === "synced" &&
      reconnecting.getStatus() === "synced",
    "A collaborative rename should preserve concurrent edits to the same node.",
  );

  const beforeRetirement = await (await worker.dispatchFetch("http://fixture/")).json();
  const sequence = beforeRetirement.sequence;
  assert.ok(await (await worker.dispatchFetch("http://fixture/snapshot-size")).json());

  const staleRetirement = await worker.dispatchFetch(
    "http://fixture/retire?sequence=" + (sequence - 1),
    { method: "POST" },
  );
  assert.deepEqual(await staleRetirement.json(), { kind: "changed", sequence });
  assert.deepEqual(await (await worker.dispatchFetch("http://fixture/")).json(), beforeRetirement);

  const retired = { kind: "retired", sequence: sequence + 1 };
  const retiredResponse = await worker.dispatchFetch("http://fixture/retire?sequence=" + sequence, {
    method: "POST",
  });
  assert.deepEqual(await retiredResponse.json(), retired);
  await until(
    () => reconnected.getStatus() === "disconnected" && reconnecting.getStatus() === "disconnected",
    "Retiring the room should close both author connections.",
  );
  await sleep(100);
  assert.equal(socketsOpened, 3);
  assert.deepEqual(await (await worker.dispatchFetch("http://fixture/")).json(), retired);
  assert.equal(await (await worker.dispatchFetch("http://fixture/snapshot-size")).json(), 0);
  assert.equal(await (await worker.dispatchFetch(grantVersionUrl)).json(), 0);

  await worker.dispose();
  worker = startRoomWorker(code, temporary);
  const recoveredSeal = await worker.dispatchFetch(rollover.sealUrl, { method: "POST" });
  assert.deepEqual(await recoveredSeal.json(), rollover.sealed);
  const sealedUpgrade = await worker.dispatchFetch(rollover.oldJoinUrl, {
    headers: { Upgrade: "websocket" },
  });
  assert.equal(sealedUpgrade.status, 409);
  assert.deepEqual(await (await worker.dispatchFetch("http://fixture/")).json(), retired);
  assert.equal(await (await worker.dispatchFetch("http://fixture/snapshot-size")).json(), 0);
  const repeated = await worker.dispatchFetch("http://fixture/retire", { method: "POST" });
  assert.deepEqual(await repeated.json(), retired);
  const retiredUpgrade = await worker.dispatchFetch("http://fixture/join?author=author-a", {
    headers: { Upgrade: "websocket" },
  });
  assert.equal(retiredUpgrade.status, 410);
  const reinitialize = await worker.dispatchFetch("http://fixture/initialize", {
    method: "POST",
    body: JSON.stringify(beforeRetirement.definition),
  });
  assert.equal(reinitialize.status, 409);
  assert.deepEqual(await reinitialize.json(), { message: "The Forms room is retired." });

  console.log(
    "Durable Object rooms recovered dropped acknowledgements, rejected stale grants after restart, rolled over a sealed generation, kept generations isolated, and rejected reuse after retirement.",
  );
} finally {
  for (const connection of connections) connection.disconnect();
  docA.destroy();
  docB.destroy();
  await worker.dispose();
  await rm(temporary, { force: true, recursive: true });
}
