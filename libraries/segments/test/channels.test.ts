import { expect, test } from "vite-plus/test";
import { trialReminders } from "../examples/channels.ts";

test("only an unavailable channel can fall back, after rechecking this trial and push consent", async () => {
  const rows = await trialReminders();
  expect(rows).toMatchObject({
    email: { status: "sent", channel: "email", attempts: 1 },
    noAddress: { status: "sent", channel: "push", attempts: 2 },
    pushOptOut: { status: "skipped", channel: "push", attempts: 1, skipReason: "OPT_OUT" },
    converted: { status: "skipped", channel: "push", attempts: 1, skipReason: "TRIAL_ENDED" },
    emailOptOut: { status: "skipped", channel: "email", attempts: 0, skipReason: "OPT_OUT" },
    rejected: { status: "failed", channel: "email", attempts: 1 },
    lostReply: { status: "unknown", channel: "email", attempts: 1 },
  });
});
