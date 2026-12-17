import { AcceptanceRefused } from "./errors.ts";
import { unsupportedStoreFeature } from "./validation.ts";
import type { FormsStore } from "./store.ts";
import type { AcceptanceInput, AcceptancePolicy, PolicyRef } from "./types.ts";

export interface SingleResponsePolicyOptions<Tx> extends PolicyRef {
  readonly store: FormsStore<Tx>;
  readonly accept?: (this: void, input: AcceptanceInput<Tx>) => void | Promise<void>;
}

/** Permit one finalized response chain per collector and form. */
export function createSingleResponsePolicy<Tx>(
  options: SingleResponsePolicyOptions<Tx>,
): AcceptancePolicy<Tx> {
  const { store, id, version, accept } = options;
  return {
    id,
    version,
    async accept(input) {
      if (!input.previousSubmission) {
        const { tenantId, collectorId, submission, tx } = input;
        const session = store.bind(tx);
        if (!session.hasOtherFinalizedResponse) {
          unsupportedStoreFeature("The store cannot enforce a single response.");
        }
        const duplicate = await session.hasOtherFinalizedResponse(
          { tenantId, collectorId },
          submission.form.id,
          submission.ref.id,
        );
        if (duplicate) throw new AcceptanceRefused("RESPONSE_ALREADY_FINALIZED");
      }

      await accept?.(input);
    },
  };
}
