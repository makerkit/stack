// LLM credit drawdown: reserve a request's priced maximum with Limits before dispatch, then
// settle the provider's actual charge in Limits and record it in Usage Metering in one
// transaction. See README.md in this directory.
import { createLimits, windows } from "@makerkit/limits";
import type { SettleResult } from "@makerkit/limits";
import { postgresLimitsStore } from "@makerkit/limits/postgres";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { createUsageMeter } from "@makerkit/usage-metering";
import { postgresUsageStore } from "@makerkit/usage-metering/postgres";

const meter = "llm-credits";
const holdMs = 15 * 60_000;

/** A provider outcome read from trusted, durable request state. */
export type ProviderReceipt = {
  key: string;
  maxCredits: number;
  actualCredits: number;
  occurredAt: Date;
};

export type LlmCreditsOptions = {
  executor: TransactionalSqlExecutor;
  /** The monthly allowance of the authenticated tenant's plan. */
  monthlyCredits: (tenantId: string) => number;
  limitsSchema?: string;
  usageSchema?: string;
};

export function llmCredits({
  executor,
  monthlyCredits,
  limitsSchema = "limits",
  usageSchema = "usage_metering",
}: LlmCreditsOptions) {
  const limits = createLimits({
    allowances: ({ tenantId }) => [
      { source: "monthly-plan", limits: { [meter]: monthlyCredits(tenantId) } },
    ],
    store: postgresLimitsStore(executor, { schema: limitsSchema }),
    meters: { [meter]: { window: windows.calendarMonth("UTC") } },
  });
  const usage = createUsageMeter({ store: postgresUsageStore(executor, { schema: usageSchema }) });

  return {
    forTenant(tenantId: string) {
      const credits = limits.forTenant(tenantId).meter(meter);
      return {
        availability: () => credits.availability(),

        /** Holds the priced maximum. Dispatch only on `{ status: "held" }`. */
        reserve: (key: string, maxCredits: number) =>
          credits.reserve({ key, quantity: maxCredits, holdMs }),

        /** Releases a hold after a definitive uncharged outcome. */
        releaseUncharged: (key: string) => credits.release({ key }),

        /** Settles the actual charge and records it once; a retry with the same receipt is safe. */
        settle(receipt: ProviderReceipt): Promise<SettleResult> {
          const { key, maxCredits, actualCredits, occurredAt } = receipt;
          if (
            !Number.isSafeInteger(actualCredits) ||
            actualCredits < 0 ||
            actualCredits > maxCredits
          ) {
            throw new RangeError("Provider cost exceeds the reservation or is invalid");
          }
          return executor.transaction(async (tx) => {
            const result = await limits
              .inTransaction(tx)
              .forTenant(tenantId)
              .meter(meter)
              .settle({ key, quantity: actualCredits });
            // A late settlement is still real usage, so it is recorded like any other.
            if (result.status === "already_released" || actualCredits === 0) return result;
            // Throws KEY_CONFLICT, rolling back the settlement, if the receipt changed.
            await usage
              .inTransaction(tx)
              .forTenant(tenantId)
              .record({ meter, key, quantity: BigInt(actualCredits), occurredAt });
            return result;
          });
        },
      };
    },
  };
}
