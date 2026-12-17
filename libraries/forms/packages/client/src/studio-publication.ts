import type { Acceptance, PublishDefinitionInput } from "@makerkit/forms";
import type { AuthoringCandidate } from "./authoring.ts";

export type StudioCutover = "finish-drafts" | "keep-open" | "close-previous" | "close-all-earlier";

const acceptance: Readonly<Record<StudioCutover, Acceptance>> = {
  "finish-drafts": "closing",
  "keep-open": "open",
  "close-previous": "closed",
  "close-all-earlier": "closed",
};

/** Prepare a replayable publication of the exact reviewed candidate. */
export function prepareStudioPublication(
  candidate: AuthoringCandidate,
  publicationId: string,
  cutover: StudioCutover = "finish-drafts",
): PublishDefinitionInput {
  if (!Object.hasOwn(acceptance, cutover)) throw new RangeError("Unknown publication cutover.");
  return Object.freeze({
    form: candidate.form,
    definition: candidate.definition,
    expectedPublishedRevisionId: candidate.expectedPublishedRevisionId,
    publicationId,
    previousAcceptance: acceptance[cutover],
    closeEarlierRevisions: cutover === "close-all-earlier",
  });
}
