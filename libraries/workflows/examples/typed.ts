import { defineAction, type Data } from "@makerkit/workflows";
import { fail, type Mapping } from "@makerkit/workflows-core";

type Host = { createDeal: (company: string, key: string) => Promise<string> };
type Lead = { company: string };
type Deal = { dealId: string };
type Config = { prefix: string };
function required(data: Data, key: string) {
  const value = data[key];
  if (typeof value !== "string" || !value.trim()) fail("INVALID_INPUT");
  return value;
}
export const deal = defineAction<Host, Lead, Deal, Config>({
  type: "crm.deal",
  version: 1,
  kind: "action",
  capability: "crm.write",
  destinations: [{ id: "company", type: "text", required: true }],
  fields: () => [{ id: "dealId", type: "text" }],
  config: (v) => ({ prefix: required(v, "prefix") }),
  input: (v) => ({ company: required(v, "company") }),
  output: (v) => ({ dealId: required(v, "dealId") }),
  // Only use this registration with a host enforcing uniqueness on executionKey.
  replaySafe: true,
  retry: { limit: 2, delayMs: 2000 },
  execute: async ({ input, context, config, executionKey }) => ({
    output: { dealId: await context.createDeal(config.prefix + input.company, executionKey) },
  }),
  simulate: () => ({ output: { dealId: "preview" } }),
});
export const mapping: Mapping = {
  company: { value: { kind: "variable", source: "form", field: "company" } },
};
