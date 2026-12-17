import { invalidInput } from "./errors.ts";

export type Allowance = {
  /** A nonnegative safe integer, or `null` for an explicit unlimited allowance. */
  cap: number | null;
  source: string;
};

export type AllowanceSource = {
  source: string;
  limits: Readonly<Partial<Record<string, number | null>>>;
};

/** Earlier sources take precedence. A null cap is an explicit unlimited allowance. */
export function resolveAllowance(
  key: string,
  sources: readonly AllowanceSource[],
  fallback: Allowance,
): Allowance {
  for (const { source, limits } of sources) {
    if (!Object.hasOwn(limits, key)) continue;
    const cap = limits[key];
    if (cap !== undefined) {
      if (cap !== null) assertQuantity(cap, 0, "cap");
      return { cap, source };
    }
  }
  if (fallback.cap !== null) assertQuantity(fallback.cap, 0, "fallback.cap");
  return { cap: fallback.cap, source: fallback.source };
}

export type Capacity<Scope extends string = string> = {
  scope: Scope;
  cap: number | null;
  used: number;
};

export type BoundedCapacity<Scope extends string = string> = {
  scope: Scope;
  cap: number;
  left: number;
};

export function remaining<Scope extends string>(
  capacity: Capacity<Scope>,
): BoundedCapacity<Scope> | null {
  const { scope, cap, used } = capacity;
  assertQuantity(used, 0, "used");
  if (cap === null) return null;
  assertQuantity(cap, 0, "cap");
  return { scope, cap, left: Math.max(0, cap - used) };
}

/** Equal remaining capacity preserves the caller's scope precedence. */
export function tightestCapacity<Scope extends string>(
  capacities: readonly Capacity<Scope>[],
): BoundedCapacity<Scope> | null {
  let tightest: BoundedCapacity<Scope> | null = null;
  for (const capacity of capacities) {
    const bounded = remaining(capacity);
    if (bounded && (!tightest || bounded.left < tightest.left)) tightest = bounded;
  }
  return tightest;
}

/**
 * Asserts a usage quantity or cap: a safe integer from `minimum`.
 *
 * @throws `LimitsError` with code `INVALID_INPUT` and details `{ path, reason }`.
 */
export function assertQuantity(quantity: number, minimum: 0 | 1 = 1, path = "quantity"): void {
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity)) {
    throw invalidInput(path, "not_safe_integer");
  }
  if (quantity < minimum) throw invalidInput(path, minimum === 0 ? "negative" : "not_positive");
}
