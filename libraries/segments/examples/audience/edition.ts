import { assignVariant, type Experiment } from "@makerkit/analytics";
import type { JsonObject, JsonValue } from "@makerkit/stack-kit";

// Keep approved templates and assignments in the same immutable campaign as the recipient
// list. Resolve the first name from the contact model so no address or name enters the queue.
const templates = {
  note: {
    version: 1,
    en: "Hi {first}, a note from our editors.",
    it: "Ciao {first}, una nota dalla redazione.",
  },
  digest: {
    version: 2,
    en: "Hi {first}, here’s your weekly digest.",
    it: "Ciao {first}, ecco le novità della settimana.",
  },
};

export function editionPayload(
  experiment: Experiment,
  tenantId: string,
  readers: readonly { id: string; locale: string }[],
): JsonObject {
  const assignments = Object.fromEntries(
    readers.map((reader) => {
      const assigned = assignVariant(experiment, { tenantId, subjectId: reader.id });
      return [
        reader.id,
        {
          variantId: assigned.id,
          contentVersion: assigned.contentVersion,
          holdout: assigned.holdout,
          locale: reader.locale,
        },
      ];
    }),
  );
  const payload = {
    edition: 13,
    experimentId: experiment.id,
    experimentVersion: experiment.version,
    templates,
    assignments,
  };
  for (const reader of readers) approvedEdition(payload, reader.id);
  return payload;
}

function fields(value: JsonValue | undefined): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Missing approved edition data");
  return value as JsonObject;
}

export function approvedEdition(payload: JsonObject, recipientId: string) {
  const { experimentId, experimentVersion } = payload;
  const { variantId, contentVersion, locale, holdout } = fields(
    fields(payload.assignments)[recipientId],
  );
  if (
    typeof experimentId !== "string" ||
    typeof experimentVersion !== "number" ||
    typeof variantId !== "string" ||
    typeof contentVersion !== "number" ||
    typeof locale !== "string" ||
    typeof holdout !== "boolean"
  )
    throw new Error("Invalid approved assignment");
  const exposure = { experimentId, experimentVersion, variantId, contentVersion };
  if (holdout) return { exposure, template: null };
  const translations = fields(fields(payload.templates)[variantId]);
  const template = translations[locale];
  if (translations.version !== contentVersion || typeof template !== "string")
    throw new Error("Missing approved translation");
  return { exposure, template };
}

export function renderEdition(payload: JsonObject, reader: { id: string; name: string }) {
  const { template } = approvedEdition(payload, reader.id);
  if (!template) throw new Error("No delivery to holdouts");
  return template.replace("{first}", () => reader.name.split(" ")[0]!);
}
