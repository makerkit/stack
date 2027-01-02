import { consentMigrations, createPostgresConsent } from "@makerkit/consent";
import {
  ChannelUnavailableError,
  MessageRejectedError,
  channelSender,
  createMessaging,
  type MessageDelivery,
} from "@makerkit/messaging";
import { migrations, postgresMessagingStore } from "@makerkit/messaging/postgres";
import { compileSegment } from "@makerkit/segments";
import { createTestDatabase, fakeClock } from "@makerkit/stack-kit/testing";

const tenantId = "studio";
const channels = ["email", "push"] as const;
const trials = compileSegment<{ paid: boolean }>({
  tenantId,
  id: "open-trials",
  revision: 1,
  dynamic: { related: (account) => !account.paid },
});

// A controlled transport. Only a missing address guarantees no email request began.
const accept = async (d: MessageDelivery) => ({
  reference: { mailbox: "local-" + d.channel, providerId: d.idempotencyKey },
});
const send = channelSender({
  async email(d) {
    switch (d.recipientId) {
      case "noAddress":
      case "pushOptOut":
      case "converted":
        throw new ChannelUnavailableError();
      case "lostReply":
        throw new Error("No acknowledgement");
      case "rejected":
        throw new MessageRejectedError("REFUSED");
      default:
        return accept(d);
    }
  },
  push: accept,
});

export async function trialReminders() {
  const db = await createTestDatabase({ migrations: [consentMigrations, migrations] });
  try {
    const clock = fakeClock("2026-10-01T12:00:00Z");
    const paid = new Set<string>();
    const consent = createPostgresConsent({ executor: db.executor });
    const target = (subjectId: string, channel: string) => ({
      tenantId,
      subjectId,
      channel,
      brandId: "studio",
      purpose: "trial",
    });
    const worker = createMessaging({
      clock,
      store: postgresMessagingStore(db.executor),
      async canSend({ tenantId: workspace, recipientId, channel }) {
        if (workspace !== tenantId) return { action: "skip", reason: "WRONG_WORKSPACE" };
        const account = {
          tenantId,
          subjectId: recipientId,
          record: { paid: paid.has(recipientId) },
          events: [],
        };
        if (!trials.evaluate(account, clock.now()).member)
          return { action: "skip", reason: "TRIAL_ENDED" };
        const decision = await consent.check(target(recipientId, channel));
        return decision.allowed ? { action: "send" } : { action: "skip", reason: "OPT_OUT" };
      },
    });
    const client = worker.forTenant(tenantId);
    async function reminder(recipientId: string) {
      let expectedRevision = 0;
      for (const channel of channels) {
        const grant = await consent.record({
          ...target(recipientId, channel),
          action: "subscribe",
          expectedRevision,
          eventId: "join-" + channel,
          evidenceId: "form-" + channel,
          occurredAt: clock.now(),
        });
        if (grant.status !== "recorded") throw new Error("Missing consent");
        expectedRevision = grant.revision;
      }
      const publication = {
        recipientId,
        key: "trial-ending/" + recipientId,
        channels,
        subject: "trial/" + recipientId,
        topic: "trial-ending",
        payload: { daysLeft: 1 },
      };
      const { id } = await client.publish(publication);
      async function withdraw(channel: string) {
        clock.advance(1);
        await consent.record({
          ...target(recipientId, channel),
          action: "unsubscribe",
          eventId: "leave",
          evidenceId: "preferences",
          occurredAt: clock.now(),
        });
      }
      if (recipientId === "emailOptOut") await withdraw("email");
      const first = await worker.deliverNext(send);
      if (first.status === "fallback") {
        if (recipientId === "pushOptOut") await withdraw("push");
        if (recipientId === "converted") paid.add(recipientId);
        await worker.deliverNext(send);
      }
      // Replaying the trigger must never queue another channel after possible acceptance.
      const replay = await client.publish(publication);
      if (
        replay.id !== id ||
        replay.status !== "duplicate" ||
        (await worker.deliverNext(send)).status !== "idle"
      )
        throw new Error("Unexpected follow-up");
      const message = await client.get({ id });
      if (!message) throw new Error("Missing reminder");
      const { status, channel, attempts, skipReason } = message;
      return { status, channel, attempts, skipReason };
    }
    return {
      email: await reminder("email"),
      noAddress: await reminder("noAddress"),
      pushOptOut: await reminder("pushOptOut"),
      converted: await reminder("converted"),
      emailOptOut: await reminder("emailOptOut"),
      rejected: await reminder("rejected"),
      lostReply: await reminder("lostReply"),
    };
  } finally {
    await db.close();
  }
}

if (import.meta.main) console.table(await trialReminders());
