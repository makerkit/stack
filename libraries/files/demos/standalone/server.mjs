import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { FilesError, isFilesError } from "@makerkit/files";

import {
  claimRecord,
  first,
  migrate,
  openRecord,
  other,
  poolForDemo,
  services,
  verifyUploads,
} from "./database.mjs";

const pool = poolForDemo();
await migrate(pool);
const { files } = services(pool, { prefix: process.env.S3_PREFIX ?? "files-demo" });
// The verification worker hashes completed uploads outside the request path.
const verifier = setInterval(() => {
  verifyUploads(files).catch((error) => console.error("Files verification failed", error.name));
}, 1000);
const port = Number(process.env.PORT ?? 4175);
const origin = `http://127.0.0.1:${port}`;

function authenticate(request) {
  const header = request.headers.authorization;
  if (!header?.startsWith("Basic ")) return null;
  const supplied = Buffer.from(header.slice(6), "base64");
  const users = [
    { scope: first, password: process.env.DEMO_ALICE_PASSWORD ?? "alice-local" },
    { scope: other, password: process.env.DEMO_BOB_PASSWORD ?? "bob-local" },
  ];
  for (const { scope, password } of users) {
    const expected = Buffer.from(`${scope.actorId}:${password}`);
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) return scope;
  }
  return null;
}

async function jsonBody(request) {
  if (!request.headers["content-type"]?.startsWith("application/json")) throw invalidRequest();
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 8192) throw invalidRequest();
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw invalidRequest();
  }
}

function invalidRequest() {
  return new FilesError("INVALID_INPUT", "Invalid request body.", {
    details: { path: "body", reason: "malformed" },
  });
}

function json(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

async function runOperation(operation, scope, payload) {
  const client = files.forTenant(scope.tenantId);
  const access = { actorId: scope.actorId, id: payload.id };
  switch (operation) {
    case "start":
      return client.start({
        actorId: scope.actorId,
        requestKey: payload.requestKey,
        declaration: payload.declaration,
      });
    case "resume":
      return client.resume({ ...access, sha256: payload.sha256 });
    case "signPart":
      return client.signPart({ ...access, number: payload.number, sha256: payload.sha256 });
    case "complete":
      return client.complete(access);
    case "abort":
      return client.abort(access);
    case "claim":
      return claimRecord({ scope, id: payload.id, files, pool });
    default:
      throw notFound();
  }
}

function notFound() {
  return new FilesError("NOT_FOUND", "Not found.");
}

async function serveAsset(response, path) {
  const contentPath = path === "/" ? "index.html" : path.slice(1);
  const asset = new URL(`./dist/${contentPath}`, import.meta.url);
  const info = await stat(asset);
  const type = path === "/" ? "text/html" : "text/javascript";
  response.writeHead(200, { "Content-Type": type, "Content-Length": info.size });
  await pipeline(createReadStream(asset), response);
}

async function route(request, response) {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  const scope = authenticate(request);
  if (!scope) {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="Local Files demo"' }).end();
    return;
  }

  const { pathname } = new URL(request.url, origin);
  if (request.method === "POST" && pathname.startsWith("/api/")) {
    if (
      (request.headers.origin && request.headers.origin !== origin) ||
      request.headers["sec-fetch-site"] === "cross-site"
    ) {
      return json(response, { error: "FORBIDDEN" }, 403);
    }
    return json(response, await runOperation(pathname.slice(5), scope, await jsonBody(request)));
  }

  if (request.method === "GET" && /^\/api\/download\/[0-9a-f-]+$/.test(pathname)) {
    const result = await openRecord({ scope, id: pathname.split("/").at(-1), files, pool });
    if (!result) throw notFound();
    const filename = encodeURIComponent(result.name).replace(
      /['()*]/g,
      (character) => `%${character.charCodeAt(0).toString(16)}`,
    );
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename*=UTF-8''${filename}`,
      "Content-Length": result.identity.size,
    });
    await pipeline(Readable.fromWeb(result.body), response);
    return;
  }

  if (
    request.method === "GET" &&
    (pathname === "/" || /^\/assets\/[a-zA-Z0-9_-]+\.js$/.test(pathname))
  ) {
    return serveAsset(response, pathname);
  }

  throw notFound();
}

const server = createServer((request, response) => {
  route(request, response).catch((error) => {
    if (response.headersSent) return response.destroy();
    if (!isFilesError(error)) {
      console.error("Files demo request failed", error.name);
      return json(response, { error: "UNAVAILABLE" }, 500);
    }
    const status = { NOT_FOUND: 404, INVALID_INPUT: 400, EXPIRED: 410 }[error.code] ?? 409;
    return json(response, { error: error.code }, status);
  });
});
server.listen(port, "127.0.0.1", () => console.log(`Files demo at ${origin}`));
process.once("SIGTERM", () => {
  clearInterval(verifier);
  server.close(() => void pool.end());
});
