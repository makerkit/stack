// One process, one synthetic campaign, no network calls. In a live worker
// claim and settle each run in their own database transaction.
import {
  runCampaignBatch,
  snapshotAudience,
  summarizeCampaign,
  type CampaignBatch,
  type CampaignCounts,
} from "@makerkit/campaigns";

const scope = { tenantId: "museum", campaignId: "late-opening" };
const audience = snapshotAudience({
  ...scope,
  recipientIds: ["phone", "tablet", "watch", "kiosk"],
  maxRecipients: 100,
});
const rows = audience.recipientIds.map((recipientId, index) => ({
  ...scope,
  recipientId,
  messageId: `notice-${index}`,
  status: "pending" as keyof CampaignCounts,
  attempt: 0,
  availableAt: 0,
}));

// The tablet was removed from the subscription after the snapshot.
const subscribed = new Set(["phone", "watch", "kiosk"]);
let now = 0;
const batch: CampaignBatch<string> = {
  ...scope,
  limit: 4,
  async claim({ tenantId, campaignId }) {
    const row = rows.find(
      (item) =>
        item.tenantId === tenantId &&
        item.campaignId === campaignId &&
        item.status === "pending" &&
        item.availableAt <= now,
    );
    if (!row) return { status: "idle" };
    if (!subscribed.has(row.recipientId)) {
      row.status = "skipped";
      return { status: "skipped" };
    }
    row.status = "sending";
    row.attempt++;
    return { ...row, status: "claimed", payload: "Galleries open until 9 pm." };
  },
  async send({ recipientId, attempt }) {
    if (recipientId === "watch") return { status: "unknown", code: "NO_RESPONSE" };
    if (recipientId === "kiosk" && attempt === 1) return { status: "not_sent", code: "BUSY" };
    return { status: "sent" };
  },
  async settle(outcome) {
    const row = rows.find(
      (item) =>
        item.tenantId === outcome.tenantId &&
        item.campaignId === outcome.campaignId &&
        item.recipientId === outcome.recipientId &&
        item.messageId === outcome.messageId &&
        item.attempt === outcome.attempt &&
        item.status === "sending",
    );
    if (!row) return { status: "stale" };
    row.status = outcome.status;
    if (outcome.status === "pending") row.availableAt = now + outcome.delayMs;
    return { status: "settled" };
  },
};

function progress() {
  const counts: Partial<Record<keyof CampaignCounts, number>> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return summarizeCampaign({ total: audience.total, counts });
}

const first = await runCampaignBatch(batch);
console.log(first, progress());
if (first.status === "retry") {
  now += first.delayMs;
  console.log(await runCampaignBatch(batch), progress());
}
console.table(rows.map(({ recipientId, attempt, status }) => ({ recipientId, attempt, status })));
