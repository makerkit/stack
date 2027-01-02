import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createAudience } from "./model.ts";

const origin = "http://127.0.0.1:4318";
const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
] as const);
let app = await createAudience();
let busy = false;
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  const fail = (status: number) => {
    res.writeHead(status);
    res.end();
  };
  if (req.headers.host !== "127.0.0.1:4318") return fail(403);
  const path = req.url ?? "/";
  const entry = files.get(path as "/" | "/app.js" | "/style.css");
  if (entry && req.method === "GET") {
    try {
      const asset = await readFile(new URL(entry[0], import.meta.url));
      res.setHeader("Content-Type", entry[1] + "; charset=utf-8");
      res.end(asset);
    } catch {
      fail(404);
    }
    return;
  }
  if (path !== "/api") return fail(404);
  if (req.method !== "GET" && req.method !== "POST") return fail(405);
  if (busy) return fail(409);
  busy = true;
  try {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET") {
      res.end(JSON.stringify(await app.state()));
      return;
    }
    if (req.headers.origin !== origin || req.headers["content-type"] !== "application/json")
      return fail(403);
    let body = "";
    for await (const data of req.setEncoding("utf8")) {
      body += String(data);
      if (body.length > 2048) return fail(413);
    }
    const input = JSON.parse(body) as Parameters<typeof app.interact>[0];
    if (input.action === "reset") {
      const previous = app;
      app = await createAudience();
      await previous.close();
      res.end(JSON.stringify(await app.state()));
    } else res.end(JSON.stringify(await app.interact(input)));
  } catch {
    fail(409);
  } finally {
    busy = false;
  }
});
server.listen(4318, "127.0.0.1", () => console.log("Audience preview", origin));
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () =>
    server.close(() => {
      void app.close();
    }),
  );
