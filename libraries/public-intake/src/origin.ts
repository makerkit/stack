export type OriginCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "origin_mismatch" | "referer_mismatch" | "origin_missing";
    };

/**
 * The request's origin as `scheme://host[:port]`: from `Origin` when the
 * header is present, else from `Referer`. `null` when neither gives one.
 * Use it to bind a token's `origin` claim to the same value `checkOrigin`
 * matched.
 */
export function requestOrigin(req: Request): string | null {
  const origin = req.headers.get("origin");
  if (origin !== null) {
    return webOrigin(origin);
  }
  const referer = req.headers.get("referer");
  return referer === null ? null : webOrigin(referer);
}

/**
 * Hygiene, not authentication: any non-browser client can send these headers.
 * A present `Origin` decides alone (browsers send it truthfully on cross-site
 * POST); `Referer` is only a fallback when `Origin` is absent. `Origin: null`
 * (sandboxed frames, opaque origins) counts as present and never matches.
 */
export function checkRequestOrigin(
  req: Request,
  allowed: ReadonlyArray<string>,
  requireHeader: boolean,
): OriginCheck {
  const allowedOrigins = new Set(allowed.map(webOrigin).filter((value) => value !== null));

  const origin = req.headers.get("origin");
  if (origin !== null) {
    return matches(origin, allowedOrigins)
      ? { ok: true }
      : { ok: false, reason: "origin_mismatch" };
  }

  const referer = req.headers.get("referer");
  if (referer !== null) {
    return matches(referer, allowedOrigins)
      ? { ok: true }
      : { ok: false, reason: "referer_mismatch" };
  }

  return requireHeader ? { ok: false, reason: "origin_missing" } : { ok: true };
}

function matches(header: string, allowed: ReadonlySet<string>): boolean {
  const origin = webOrigin(header);
  return origin !== null && allowed.has(origin);
}

export function webOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    // only web origins: `blob:https://allowed/…` would otherwise report the
    // inner origin, and data:, file: and "null" are opaque
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}
