import { webOrigin } from "./origin.ts";
import { REFUSED, refusalResponse } from "./refusal.ts";

/**
 * CORS headers for a cross-origin response. `Access-Control-Allow-Origin` is set only when the
 * request's `Origin` is one of `origins`, echoing that exact origin. `Vary: Origin` is always
 * set, so a cache never serves one site's grant to another.
 */
export function corsHeaders(req: Request, origins: ReadonlyArray<string>): Headers {
  const headers = new Headers({ vary: "Origin" });
  const origin = allowedOrigin(req, origins);
  if (origin !== null) {
    headers.set("access-control-allow-origin", origin);
    // lets the page read how long to wait after a 429
    headers.set("access-control-expose-headers", "Retry-After");
  }
  return headers;
}

export interface PreflightOptions {
  /** Defaults to `["POST"]`. */
  readonly methods?: ReadonlyArray<string>;
  /** Request headers the page may send. Defaults to `["content-type"]`. */
  readonly headers?: ReadonlyArray<string>;
  /** How long the browser may cache the grant. Defaults to 600. */
  readonly maxAgeSeconds?: number;
}

/**
 * The answer to a CORS preflight (`OPTIONS`): 204 with the grant when the request's `Origin` is
 * one of `origins`, otherwise the generic refusal with no grant. Pass an empty list for an
 * unknown or closed target, so the answer doesn't reveal which targets exist.
 */
export function preflightResponse(
  req: Request,
  origins: ReadonlyArray<string>,
  o: PreflightOptions = {},
): Response {
  const headers = corsHeaders(req, origins);
  if (!headers.has("access-control-allow-origin")) {
    return refusalResponse(REFUSED, headers);
  }
  // a preflight has no body for the page to read
  headers.delete("access-control-expose-headers");
  headers.set("access-control-allow-methods", (o.methods ?? ["POST"]).join(", "));
  headers.set("access-control-allow-headers", (o.headers ?? ["content-type"]).join(", "));
  headers.set("access-control-max-age", String(o.maxAgeSeconds ?? 600));
  return new Response(null, { status: 204, headers });
}

function allowedOrigin(req: Request, origins: ReadonlyArray<string>): string | null {
  // CORS is decided by `Origin` alone: browsers always send it on cross-origin requests
  const header = req.headers.get("origin");
  const origin = header === null ? null : webOrigin(header);
  if (origin === null) {
    return null;
  }
  return origins.some((allowed) => webOrigin(allowed) === origin) ? origin : null;
}
