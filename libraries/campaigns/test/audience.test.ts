import { expect, test } from "vite-plus/test";
import {
  CampaignsError,
  isCampaignsError,
  snapshotAudience,
  summarizeCampaign,
} from "@makerkit/campaigns";

const scope = { tenantId: "studio", campaignId: "fall", maxRecipients: 3 };

test("snapshot is detached, immutable, ordered and scoped to one campaign", () => {
  const recipientIds = ["2", "1", " 1"];
  const audience = snapshotAudience({ ...scope, recipientIds });
  recipientIds.reverse();
  expect(audience).toEqual({
    tenantId: "studio",
    campaignId: "fall",
    total: 3,
    recipientIds: ["2", "1", " 1"],
  });
  expect(Object.isFrozen(audience.recipientIds)).toBe(true);
  expect(Object.isFrozen(audience)).toBe(true);
  expect(snapshotAudience({ ...scope, recipientIds: [] }).total).toBe(0);
});

test("refuse duplicates and oversize lists instead of quietly changing the reviewed audience", () => {
  for (const patch of [
    { tenantId: "" },
    { campaignId: "a\n" },
    { recipientIds: ["a", "a"] },
    { recipientIds: ["\ud800"] },
    { recipientIds: Array<string>(2) },
    { maxRecipients: 1.5 },
    { maxRecipients: 0 },
  ]) {
    expect(() => snapshotAudience({ ...scope, recipientIds: ["a"], ...patch })).toThrow(
      CampaignsError,
    );
  }
  try {
    snapshotAudience({ ...scope, recipientIds: ["a", "b", "c", "private-id"] });
    expect.fail("accepted four recipients");
  } catch (error) {
    expect(isCampaignsError(error, "AUDIENCE_TOO_LARGE")).toBe(true);
    expect(JSON.stringify(error)).not.toContain("private-id");
  }
});

test("a live hold cannot settle, even with no pending rows", () => {
  expect(summarizeCampaign({ total: 2, counts: { sent: 1, sending: 1 } })).toEqual({
    status: "active",
    outstanding: 1,
  });
  expect(
    summarizeCampaign({ total: 8, counts: { sent: 2, unknown: 3, skipped: 2, failed: 1 } }),
  ).toEqual({
    status: "complete",
    used: 5,
    released: 3,
  });
  expect(summarizeCampaign({ total: 0, counts: {} })).toEqual({
    status: "complete",
    used: 0,
    released: 0,
  });
});

test("missing rows, unfamiliar states and inaccurate counters cannot release a reservation", () => {
  for (const counts of [
    { sent: 2 },
    { sent: 0 },
    { sent: -1, pending: 2 },
    { sent: NaN },
    { sent: 0.5, unknown: 0.5 },
    { sent: 1, extra: 0 },
  ])
    expect(() => summarizeCampaign({ total: 1, counts })).toThrow(CampaignsError);
  expect(() =>
    summarizeCampaign({
      total: Number.MAX_SAFE_INTEGER + 1,
      counts: { sent: Number.MAX_SAFE_INTEGER + 1 },
    }),
  ).toThrow(CampaignsError);
});
