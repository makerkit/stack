import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import assert from "node:assert/strict";

export async function bundleRoomWorker() {
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("./worker.mjs", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    external: ["cloudflare:workers"],
  });
  return bundle.outputFiles[0].text;
}

export function startRoomWorker(bundle, persistencePath) {
  const name = "forms-room";
  return new Miniflare({
    resourcePersistencePath: persistencePath,
    workers: [
      {
        config: {
          name,
          compatibilityDate: "2026-07-10",
          manifest: {
            mainModule: "worker.mjs",
            modules: { "worker.mjs": { type: "esm", contents: bundle } },
          },
          exports: { FormsYjsRoom: { type: "durable-object", storage: "sqlite" } },
          env: { ROOMS: { type: "durable-object", worker: name, exportName: "FormsYjsRoom" } },
        },
        dev: {},
      },
    ],
  });
}

export async function until(predicate, message) {
  for (let attempts = 0; attempts < 200; attempts += 1) {
    if (predicate()) return;
    await sleep(20);
  }
  assert.fail(message);
}

export function editorSocket(address, author, grantMs, room) {
  const url = new URL("/join", address);
  url.protocol = "ws:";
  url.searchParams.set("author", author);
  if (grantMs !== undefined) url.searchParams.set("grantMs", String(grantMs));
  if (room !== undefined) url.searchParams.set("room", room);
  return new WebSocket(url);
}
