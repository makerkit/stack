import type { ConformanceCase } from "../types.ts";
import { commandCases } from "./commands.ts";
import { idempotencyCases } from "./idempotency.ts";
import { idempotencyRaceCases } from "./idempotency-races.ts";
import { lifecycleCases } from "./lifecycle.ts";
import { propertyCases } from "./properties.ts";
import { precisionCases } from "./precision.ts";
import { raceCases } from "./races.ts";
import { tenancyCases } from "./tenancy.ts";
import { transactionCases } from "./transactions.ts";
import { scheduleRemovalCases } from "./schedule-removal.ts";

/** Every conformance case, sequential suites first and race suites last. */
export function allCases<Tx>(): ConformanceCase<Tx>[] {
  return [
    ...commandCases<Tx>(),
    ...lifecycleCases<Tx>(),
    ...idempotencyCases<Tx>(),
    ...tenancyCases<Tx>(),
    ...precisionCases<Tx>(),
    ...transactionCases<Tx>(),
    ...scheduleRemovalCases<Tx>(),
    ...raceCases<Tx>(),
    ...idempotencyRaceCases<Tx>(),
    ...propertyCases<Tx>(),
  ];
}
