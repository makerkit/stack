// A symbol brand: JSON (a schema's input) can't carry one, so `isRefusal`
// tells `T | Refusal` apart for any T. `Symbol.for` keeps two installed copies
// of the package agreeing.
const REFUSAL: unique symbol = Symbol.for("@makerkit/public-intake.refusal");

/**
 * What the respondent is told, and nothing more. The reason a guard tripped
 * goes only to the `GuardEvent` log, so a refusal is never an oracle.
 */
export type RefusalKind = "too_large" | "rate_limited" | "refused";

export interface Refusal {
  readonly [REFUSAL]: true;
  readonly kind: RefusalKind;
  /** Set only on `rate_limited`: seconds until the window resets. */
  readonly retryAfterSeconds?: number;
}

export const TOO_LARGE: Refusal = Object.freeze({
  [REFUSAL]: true as const,
  kind: "too_large",
});

/**
 * The generic 400 refusal every guard returns for a bad origin, payload or token. Return it
 * yourself for an application refusal, such as an unknown or closed form, so the response
 * can't tell a prober which check failed or whether the target exists.
 */
export const REFUSED: Refusal = Object.freeze({
  [REFUSAL]: true as const,
  kind: "refused",
});

export function rateLimited(retryAfterSeconds: number): Refusal {
  return Object.freeze({
    [REFUSAL]: true as const,
    kind: "rate_limited",
    retryAfterSeconds,
  });
}

export function isRefusal(value: unknown): value is Refusal {
  return (
    typeof value === "object" && value !== null && (value as Partial<Refusal>)[REFUSAL] === true
  );
}

const STATUS: Readonly<Record<RefusalKind, number>> = {
  too_large: 413,
  rate_limited: 429,
  refused: 400,
};

/** One generic body for every refusal: it never says what failed or exists. */
export const REFUSAL_BODY = '{"error":"unavailable"}';

// `HeadersInit` is a DOM-only name; this type exists in every runtime's lib
type HeadersInput = ConstructorParameters<typeof Headers>[0];

/**
 * The response for any refusal. `cors` headers are applied first, so they can
 * never replace the content type, caching or `Retry-After`.
 */

export function refusalResponse(r: Refusal, cors?: HeadersInput): Response {
  const headers = new Headers(cors);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  if (r.kind === "rate_limited" && r.retryAfterSeconds !== undefined) {
    headers.set("retry-after", String(Math.max(1, Math.ceil(r.retryAfterSeconds))));
  }
  return new Response(REFUSAL_BODY, { status: STATUS[r.kind], headers });
}
