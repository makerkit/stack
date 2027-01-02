import { CampaignsError, checkCount, checkId, checkObject, invalid } from "./errors.ts";

export { CampaignsError, isCampaignsError, type CampaignsErrorCode } from "./errors.ts";
export {
  runCampaignBatch,
  type CampaignAttempt,
  type CampaignBatch,
  type CampaignBatchResult,
  type CampaignClaim,
  type CampaignDelivery,
  type CampaignOutcome,
  type CampaignSettlement,
} from "./batch.ts";

/** Both IDs come from trusted host context. */
export interface CampaignScope {
  readonly tenantId: string;
  readonly campaignId: string;
}

export interface CampaignAudience extends CampaignScope {
  readonly recipientIds: readonly string[];
  readonly total: number;
}

/**
 * Copy an ordered, fixed list of distinct IDs before reserving capacity.
 * For large database lists keep the snapshot in SQL and check the inserted
 * count against the cap inside the same transaction.
 */
export function snapshotAudience(
  input: CampaignScope & {
    readonly maxRecipients: number;
    readonly recipientIds: readonly string[];
  },
): CampaignAudience {
  checkObject(input, "audience");
  const { tenantId, campaignId, maxRecipients, recipientIds } = input;
  checkId(tenantId, "tenantId");
  checkId(campaignId, "campaignId");
  checkCount(maxRecipients, "maxRecipients", 1);
  if (!Array.isArray(recipientIds)) invalid("recipientIds", "not_array");
  const total = recipientIds.length;
  if (total > maxRecipients) {
    throw new CampaignsError("AUDIENCE_TOO_LARGE", "Recipient limit exceeded.");
  }
  const ids = new Set<string>();
  for (let index = 0; index < total; index++) {
    const id = recipientIds[index];
    checkId(id, "recipientIds");
    if (ids.has(id)) invalid("recipientIds", "duplicate");
    ids.add(id);
  }
  return Object.freeze({ tenantId, campaignId, recipientIds: Object.freeze([...ids]), total });
}

export type CampaignCounts = Readonly<
  Partial<Record<"pending" | "sending" | "sent" | "unknown" | "skipped" | "failed", number>>
>;

export type CampaignSummary =
  | { readonly status: "active"; readonly outstanding: number }
  | { readonly status: "complete"; readonly used: number; readonly released: number };

/**
 * Reconcile a grouped count from one consistent snapshot. Only a complete
 * campaign can release a reservation. Unknown submissions consume a unit.
 */
export function summarizeCampaign(input: {
  readonly total: number;
  readonly counts: CampaignCounts;
}): CampaignSummary {
  checkObject(input, "campaign");
  const { total, counts } = input;
  checkCount(total, "total");
  checkObject(counts, "counts");
  let outstanding = 0;
  let used = 0;
  let released = 0;
  for (const [status, count] of Object.entries(counts)) {
    checkCount(count, "counts");
    switch (status) {
      case "pending":
      case "sending":
        outstanding += count;
        break;
      case "sent":
      case "unknown":
        used += count;
        break;
      case "skipped":
      case "failed":
        released += count;
        break;
      default:
        invalid("counts", "unknown_status");
    }
  }
  if (used + released + outstanding !== total) {
    throw new CampaignsError("INCONSISTENT_TOTAL", "Counts do not match the original audience.");
  }
  return outstanding ? { status: "active", outstanding } : { status: "complete", used, released };
}
