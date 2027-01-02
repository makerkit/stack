import { expect, test } from "vite-plus/test";
import {
  CampaignsError,
  runCampaignBatch,
  summarizeCampaign,
  type CampaignBatch,
  type CampaignClaim,
  type CampaignOutcome,
  type CampaignSettlement,
} from "@makerkit/campaigns";

const scope = { tenantId: "shop", campaignId: "launch" };
const claim = {
  ...scope,
  status: "claimed",
  recipientId: "customer",
  messageId: "message",
  attempt: 1,
  payload: 42,
} as const;
const options: CampaignBatch<number> = {
  ...scope,
  limit: 1,
  claim: async () => claim,
  send: async () => ({ status: "sent" }),
  settle: async () => ({ status: "settled" }),
};
const retry = { maxAttempts: 3, initialDelayMs: 50, multiplier: 2, maxDelayMs: 80 };

test("reject invalid configuration before committing the first claim", async () => {
  let claimed = false;
  for (const patch of [
    { limit: 0 },
    { limit: Infinity },
    { limit: 1.5 },
    { tenantId: "" },
    { retry: { ...retry, multiplier: 0 } },
    { retry: { ...retry, maxAttempts: 1.5 } },
    { retry: { ...retry, initialDelayMs: 1000 } },
    { settle: null as never },
  ]) {
    await expect(
      runCampaignBatch({
        ...options,
        ...patch,
        claim: async () => {
          claimed = true;
          return claim;
        },
      }),
    ).rejects.toThrow(CampaignsError);
  }
  expect(claimed).toBe(false);
});

test("wrong tenant, campaign, attempt or malformed delivery never leaves the worker", async () => {
  const sent: number[] = [];
  for (const patch of [
    { tenantId: "other" },
    { campaignId: "another" },
    { recipientId: "" },
    { messageId: "\0" },
    { attempt: 0 },
    { attempt: 4 },
    { attempt: 0.5 },
    { status: "checking" as never },
  ]) {
    await expect(
      runCampaignBatch({
        ...options,
        retry,
        claim: async () => ({ ...claim, ...patch }),
        send: async ({ payload }) => {
          sent.push(payload);
          return { status: "sent" };
        },
      }),
    ).rejects.toThrow(CampaignsError);
  }
  expect(sent).toEqual([]);
});

test("a repeated recipient or message in the same batch cannot send twice", async () => {
  for (const second of [
    { ...claim, messageId: "two" },
    { ...claim, recipientId: "two" },
  ]) {
    const rows = [claim, second];
    const sent: string[] = [];
    await expect(
      runCampaignBatch({
        ...options,
        limit: 2,
        claim: async () => rows.shift()!,
        send: async ({ messageId }) => {
          sent.push(messageId);
          return { status: "sent" };
        },
      }),
    ).rejects.toThrow(CampaignsError);
    expect(sent).toEqual(["message"]);
  }
});

test("all skipped or abandoned rows still count against the batch budget", async () => {
  const rows = ["skipped", "unknown", "skipped"] as const;
  let visited = 0;
  const result = await runCampaignBatch({
    ...options,
    limit: 3,
    claim: async () => (visited < rows.length ? { status: rows[visited++]! } : claim),
  });
  expect(result).toEqual({ status: "done", submissions: 0 });
  expect(visited).toBe(3);
});

test("only a confirmed refusal requeues with capped backoff, and only below the attempt limit", async () => {
  const states: CampaignSettlement[] = [];
  const results = [];
  for (const attempt of [1, 2, 3]) {
    results.push(
      await runCampaignBatch({
        ...options,
        limit: 2,
        retry,
        claim: async () => ({ ...claim, attempt }),
        send: async () => ({ status: "not_sent", code: "BUSY" }),
        settle: async (receipt) => {
          states.push(receipt);
          return { status: "settled" };
        },
      }),
    );
  }
  expect(states).toMatchObject([
    { status: "pending", code: "BUSY", delayMs: 50, attempt: 1 },
    { status: "pending", code: "BUSY", delayMs: 80, attempt: 2 },
    { status: "failed", code: "BUSY", attempt: 3 },
  ]);
  expect(results).toEqual([
    { status: "retry", delayMs: 50, submissions: 1 },
    { status: "retry", delayMs: 80, submissions: 1 },
    { status: "done", submissions: 1 },
  ]);
});

test("thrown and malformed responses stay unknown without exposing raw provider data", async () => {
  const results: CampaignSettlement[] = [];
  const senders: Array<CampaignBatch<number>["send"]> = [
    async () => {
      throw new Error("private");
    },
    async () => ({ status: "not_sent", code: "private@example.com" }),
    async () => ({
      get status(): never {
        throw new Error("private");
      },
    }),
    async () => null as never,
    async () => ({ status: "unrecognized" }) as never,
  ];
  for (const send of senders) {
    await runCampaignBatch({
      ...options,
      send,
      settle: async (receipt) => {
        results.push(receipt);
        return { status: "settled" };
      },
    });
  }
  expect(results.map(({ status }) => status)).toEqual(Array(senders.length).fill("unknown"));
  expect(JSON.stringify(results)).not.toContain("private");
});

test("settlement uses the original claim even if the sender mutates its arguments", async () => {
  const receipts: CampaignSettlement[] = [];
  await runCampaignBatch({
    ...options,
    send: async (row) => {
      Object.assign(row, { attempt: 4, tenantId: "other", recipientId: "another" });
      return { status: "sent" };
    },
    settle: async (row) => {
      receipts.push(row);
      return { status: "settled" };
    },
  });
  expect(receipts).toEqual([
    {
      ...scope,
      messageId: "message",
      recipientId: "customer",
      attempt: 1,
      status: "sent",
    },
  ]);
});

test("failed settlement leaves recovery to the durable claim, with no second submission", async () => {
  let state = "pending";
  const received: string[] = [];
  const run = () =>
    runCampaignBatch({
      ...options,
      claim: async (): Promise<CampaignClaim<number>> => {
        if (state === "sending") {
          state = "unknown";
          return { status: "unknown" };
        }
        state = "sending";
        return claim;
      },
      send: async ({ messageId }) => {
        received.push(messageId);
        return { status: "sent" };
      },
      settle: async () => {
        throw new Error("store unavailable");
      },
    });
  await expect(run()).rejects.toThrow("store unavailable");
  expect(state).toBe("sending");
  await expect(run()).resolves.toEqual({ status: "done", submissions: 0 });
  expect(state).toBe("unknown");
  expect(received).toEqual(["message"]);
});

test("two workers, one live claim, a revoked recipient and an expired settlement", async () => {
  const opened = Promise.withResolvers<void>();
  const response = Promise.withResolvers<CampaignOutcome>();
  let state = "pending";
  let consent = true;
  let second = true;
  let submitted = 0;
  const run = () =>
    runCampaignBatch({
      ...options,
      limit: 3,
      claim: async (): Promise<CampaignClaim<number>> => {
        if (state === "pending") {
          state = "sending";
          return claim;
        }
        if (second) {
          second = false;
          if (!consent) return { status: "skipped" };
          return { ...claim, messageId: "two", recipientId: "second" };
        }
        return { status: "idle" };
      },
      send: async () => {
        submitted++;
        opened.resolve();
        return response.promise;
      },
      settle: async (result) => {
        if (state !== "sending") return { status: "stale" };
        state = result.status;
        return { status: "settled" };
      },
    });
  const first = run();
  await opened.promise;
  consent = false;
  expect(await run()).toEqual({ status: "idle", submissions: 0 });
  // The host has expired the first worker's sending claim before its late response.
  state = "unknown";
  response.resolve({ status: "not_sent", code: "BUSY" });
  expect(await first).toEqual({ status: "lease_lost", submissions: 1 });
  expect(submitted).toBe(1);
  expect(summarizeCampaign({ total: 2, counts: { [state]: 1, skipped: 1 } })).toEqual({
    status: "complete",
    used: 1,
    released: 1,
  });
});

test("withdrawn campaign stops the batch without contacting another recipient", async () => {
  let live = true;
  const result = await runCampaignBatch({
    ...options,
    limit: 20,
    claim: async () => (live ? claim : { status: "gone" }),
    send: async () => {
      live = false;
      return { status: "sent" };
    },
  });
  expect(result).toEqual({ status: "gone", submissions: 1 });
});

test("an inherited or contradictory retry marker never reopens a claimed submission", async () => {
  for (const outcome of [
    { status: "not_sent", code: "BUSY", accepted: true },
    Object.create({ status: "not_sent", code: "BUSY" }) as CampaignOutcome,
  ]) {
    const receipts: CampaignSettlement[] = [];
    await runCampaignBatch({
      ...options,
      send: async () => outcome as CampaignOutcome,
      settle: async (row) => {
        receipts.push(row);
        return { status: "settled" };
      },
    });
    expect(receipts).toMatchObject([{ status: "unknown", code: "INVALID_OUTCOME" }]);
  }
});

test("a claim without its payload is refused before submission", async () => {
  const { payload: _, ...incomplete } = claim;
  await expect(
    runCampaignBatch({
      ...options,
      claim: async () => incomplete as CampaignClaim<number>,
    }),
  ).rejects.toThrow(CampaignsError);
});
