import { LimitsError } from "./errors.ts";
import { assertQuantity, remaining, type BoundedCapacity, type Capacity } from "./policy.ts";

/** Internal: the `LIMIT_REACHED` refusal for a bounded capacity. */
export function limitReached(refusal: BoundedCapacity): LimitsError {
  return new LimitsError("LIMIT_REACHED", `The ${refusal.scope} allowance is exhausted.`, {
    details: { scope: refusal.scope, cap: refusal.cap, left: refusal.left },
  });
}

/**
 * Checks capacities in precedence order, then commits. Call it inside the transaction that
 * locks the read and owns the write.
 *
 * @throws `LimitsError` `LIMIT_REACHED` for the first capacity that cannot admit the quantity;
 *   `commit` is not called.
 */
export async function admitUsage<Value, Scope extends string>({
  quantity,
  read,
  commit,
}: {
  quantity: number;
  read: () => Promise<readonly Capacity<Scope>[]>;
  commit: () => Promise<Value>;
}): Promise<Value> {
  assertQuantity(quantity);
  for (const capacity of await read()) {
    const available = remaining(capacity);
    if (available && quantity > available.left) throw limitReached(available);
  }
  return commit();
}

/**
 * For a counter that enforces its cap in the mutation itself, including across concurrent
 * writers. `commit` returns `undefined` when the guarded write matched no row.
 *
 * @throws `LimitsError` `LIMIT_REACHED` (or the error `refuse` builds) when the quantity
 *   exceeds the cap or the guarded write refused it.
 */
export async function recordUsage<Result>({
  quantity,
  cap,
  refuse = () => limitReached({ scope: "counter", cap: cap ?? 0, left: 0 }),
  commit,
}: {
  quantity: number;
  cap: number | null;
  refuse?: () => Error;
  commit: () => Promise<Result | undefined>;
}): Promise<Result> {
  assertQuantity(quantity);
  if (cap !== null) {
    assertQuantity(cap, 0, "cap");
    if (quantity > cap) throw refuse();
  }
  const result = await commit();
  if (result === undefined) throw refuse();
  return result;
}

/**
 * Reads the recorded quantity inside the active transaction, then writes the new one and
 * moves its aggregate by the difference.
 *
 * @throws `LimitsError` `NOT_FOUND` when `read` finds no record; `commit` is not called.
 */
export async function applySettlement({
  quantity,
  read,
  commit,
}: {
  quantity: number;
  read: () => Promise<number | null>;
  commit: (delta: number) => Promise<void>;
}): Promise<{ status: "settled"; delta: number }> {
  assertQuantity(quantity, 0);
  const before = await read();
  if (before === null) throw new LimitsError("NOT_FOUND", "No usage record to settle.");
  assertQuantity(before, 0, "recorded");
  const delta = quantity - before;
  await commit(delta);
  return { status: "settled", delta };
}
