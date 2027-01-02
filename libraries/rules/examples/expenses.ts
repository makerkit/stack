import assert from "node:assert/strict";
import { compileRules, type RuleDefinition } from "@makerkit/rules";

interface Expense {
  amountUSD: string;
  files: readonly { kind: string }[];
}

const policy: RuleDefinition = {
  version: 1,
  fallback: "standard",
  rules: [
    {
      id: "receipt",
      name: "Request a missing receipt",
      enabled: true,
      outcome: "request-receipt",
      when: {
        match: "all",
        rules: [
          { field: "cost", operator: "gte", values: ["75.00"] },
          { field: "hasReceipt", operator: "false", values: [] },
        ],
      },
    },
    {
      id: "large",
      name: "Finance review",
      enabled: true,
      outcome: "finance",
      when: {
        match: "all",
        rules: [{ field: "cost", operator: "gte", values: ["1000"] }],
      },
    },
  ],
};

const nextStep = compileRules(policy, {
  revision: "travel/12",
  outcomes: ["request-receipt", "finance", "standard"],
  fields: {
    cost: { type: "currency", operators: ["gte"], read: (row: Expense) => row.amountUSD },
    hasReceipt: {
      type: "boolean",
      operators: ["false"],
      read: (row: Expense) => row.files.some((file) => file.kind === "receipt"),
    },
  },
});

const expense = { amountUSD: "1000.00", files: [] };
const missing = nextStep(expense, "travel/12");
assert.equal(missing.outcome, "request-receipt");
assert.deepEqual(missing.trace, [
  { id: "receipt", status: "selected" },
  { id: "large", status: "overlap" },
]);
const complete = nextStep({ ...expense, files: [{ kind: "receipt" }] }, "travel/12");
assert.equal(complete.outcome, "finance");
assert.equal(nextStep({ ...expense, amountUSD: "74.99" }, "travel/12").outcome, "standard");
console.log("Before attaching the receipt", missing.outcome, "After", complete.outcome);
