import assert from "node:assert/strict";
import { compileRules, isRulesError, type RuleDefinition } from "@makerkit/rules";

interface Ticket {
  id: string;
  team: string;
  subject: string;
  seats: number;
  version: number;
  owner: string | null;
}

const definition: RuleDefinition = {
  version: 1,
  fallback: "alex",
  rules: [
    {
      id: "billing",
      name: "Billing questions",
      enabled: true,
      outcome: "sam",
      when: {
        match: "any",
        rules: [
          { field: "subject", operator: "contains", values: ["invoice"] },
          { field: "subject", operator: "contains", values: ["plan"] },
        ],
      },
    },
    {
      id: "tech",
      name: "Product specialists",
      enabled: true,
      outcome: "maya",
      when: {
        match: "any",
        rules: [
          { field: "subject", operator: "contains", values: ["export"] },
          { field: "subject", operator: "contains", values: ["domain"] },
          { field: "seats", operator: "gte", values: ["20"] },
        ],
      },
    },
  ],
};

// This in-memory example represents a single team and an authenticated staff session.
const session = { team: "north", canAssign: true };
const ticket: Ticket = {
  id: "case-519",
  team: "north",
  subject: "CSV export",
  seats: 12,
  version: 7,
  owner: null,
};
const catalog = {
  outcomes: ["alex", "sam", "maya"],
  fields: {
    subject: { type: "text", operators: ["contains"], read: (row: Ticket) => row.subject },
    seats: { type: "number", operators: ["gte"], read: (row: Ticket) => row.seats },
  },
} as const;
const published = { revision: "north/support/4", definition };
const route = compileRules(published.definition, { ...catalog, revision: published.revision });
const draft = structuredClone(definition);
draft.rules[1]!.enabled = false;
const simulate = compileRules(draft, { ...catalog, revision: "draft/5" });
const suggestion = route(ticket, published.revision);
const preview = simulate(ticket, "draft/5");
assert.equal(suggestion.outcome, "maya");
assert.equal(preview.outcome, "alex");
assert.equal(ticket.owner, null);
console.log("Published suggestion", suggestion.outcome, "Draft suggestion", preview.outcome);

// In a database, reload the published rules, permissions and ticket under the write lock.
// Compare the expected versions and reviewed owner before applying the suggestion.
function confirm(input: { id: string; version: number; revision: string; owner: string }) {
  if (!session.canAssign || session.team !== ticket.team || input.id !== ticket.id)
    return "unavailable";
  if (input.version !== ticket.version) return "stale";
  const decide = compileRules(published.definition, { ...catalog, revision: published.revision });
  const result = decide(ticket, input.revision);
  if (result.outcome !== input.owner) return "stale";
  ticket.owner = result.outcome;
  ticket.version++;
  return "assigned";
}

const reviewed = {
  id: ticket.id,
  version: ticket.version,
  revision: suggestion.revision,
  owner: suggestion.outcome,
};
assert.throws(
  () => confirm({ ...reviewed, revision: preview.revision }),
  (error) => isRulesError(error, "REVISION_MISMATCH"),
);
assert.equal(confirm({ ...reviewed, owner: preview.outcome }), "stale");
session.canAssign = false;
assert.equal(confirm(reviewed), "unavailable");
session.canAssign = true;
assert.equal(ticket.owner, null);
assert.equal(confirm(reviewed), "assigned");
assert.equal(confirm(reviewed), "stale");
console.log("After staff confirmation", ticket.owner);
