import { AcceptanceRefused } from "./errors.ts";
import { unsupportedStoreFeature } from "./validation.ts";
import type { FormsStore } from "./store.ts";
import type { AcceptanceInput, AcceptancePolicy, PolicyRef } from "./types.ts";

export interface CollectorCapacityPolicyOptions<Tx> extends PolicyRef {
  readonly store: FormsStore<Tx>;
  readonly maxCollectors: number;
  readonly accept?: (this: void, input: AcceptanceInput<Tx>) => void | Promise<void>;
}

/** Limit the number of distinct collectors with finalized responses for a form. */
export function createCollectorCapacityPolicy<Tx>(
  options: CollectorCapacityPolicyOptions<Tx>,
): AcceptancePolicy<Tx> {
  const { store, id, version, maxCollectors, accept } = options;
  if (!Number.isSafeInteger(maxCollectors) || maxCollectors < 1 || maxCollectors > 2_147_483_647) {
    throw new RangeError("maxCollectors must be an integer between 1 and 2147483647.");
  }

  return {
    id,
    version,
    async accept(input) {
      if (!input.previousSubmission) {
        const { tenantId, collectorId, submission, tx } = input;
        const session = store.bind(tx);
        if (!session.hasCapacityForCollector) {
          unsupportedStoreFeature("The store cannot enforce collector capacity.");
        }

        const hasCapacity = await session.hasCapacityForCollector(
          { tenantId, collectorId },
          submission.form.id,
          submission.ref.id,
          maxCollectors,
        );
        if (!hasCapacity) throw new AcceptanceRefused("COLLECTION_CAPACITY_REACHED");
      }

      await accept?.(input);
    },
  };
}
