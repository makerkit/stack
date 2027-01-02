import { createAnalytics, defineExperiment, assignVariant } from "@makerkit/analytics";
import { campaignMessaging, defaultMessagingSchema } from "@makerkit/campaigns/messaging";
import { migrations as campaigns, type CampaignRecord } from "@makerkit/campaigns/postgres";
import { createPostgresConsent } from "@makerkit/consent";
import { type BusinessEvent } from "@makerkit/events";
import { createTestEvents } from "@makerkit/events/testing";
import { migrations as messaging } from "@makerkit/messaging/postgres";
import { alignSeries, bucketDays } from "@makerkit/reporting";
import { compileRules } from "@makerkit/rules";
import {
  compileSegment,
  preview,
  workflowTrigger,
  postgresSegments,
  migrations as segments,
} from "@makerkit/segments";
import { type JsonObject } from "@makerkit/stack-kit";
import { migrate } from "@makerkit/stack-kit/sql";
import { approvedEdition, editionPayload, renderEdition } from "./edition.ts";
import { fakeClock } from "@makerkit/stack-kit/testing";
import { createWorkflows, defineAction } from "@makerkit/workflows";
import { migrations as flows, postgresWorkflowsStore } from "@makerkit/workflows-postgres";

const tenantId = "paper-studio";
const day = 86400000;
const origin = Date.parse("2026-09-13T10:00:00Z");
const names = [
  "Maya Chen",
  "Luca Bassi",
  "Jules Hart",
  "Ana Vega",
  "Cleo Ward",
  "Sam Lowe",
  "Pia Moretti",
  "Hana Park",
  "Ari Kim",
  "Leon Wolf",
  "Noa Stern",
  "Sofia Conti",
];
const contacts = names.map((name, i) => ({
  name,
  id: "subscriber-" + (i + 1),
  locale: i % 5 === 1 ? "it" : "en",
}));
const people = new Map(contacts.map((p) => [p.id, p]));
const normalize = (data: JsonObject) => data;
const definitions = {
  "issue.open": { 1: normalize },
  "issue.click": { 1: normalize },
  "trial.start": { 1: normalize },
  "trial.convert": { 1: normalize },
  "delivery.confirmed": { 1: normalize },
  "test.exposure": { 1: normalize },
};
type Stats = { opens: number; clicks: number };
export const classify = compileRules<Stats>(
  {
    version: 1,
    fallback: "Regular",
    rules: [
      {
        id: "engaged",
        name: "Active readers",
        enabled: true,
        outcome: "Engaged",
        when: {
          match: "all",
          rules: [
            { field: "opens", operator: "gte", values: ["8"] },
            { field: "clicks", operator: "gte", values: ["2"] },
          ],
        },
      },
      {
        id: "winback",
        name: "Dormant",
        enabled: true,
        outcome: "Win-back",
        when: { match: "all", rules: [{ field: "opens", operator: "lt", values: ["3"] }] },
      },
    ],
  },
  {
    revision: "r1",
    outcomes: ["Engaged", "Regular", "Win-back"],
    fields: {
      opens: { type: "number", read: (r) => r.opens },
      clicks: { type: "number", read: (r) => r.clicks },
    },
  },
);
const experiment = defineExperiment({
  id: "issue-13",
  version: 1,
  startsAt: new Date(origin - day),
  endsAt: new Date(origin + day),
  windowMs: 7 * day,
  variants: [
    { id: "note", contentVersion: 1, weight: 4 },
    { id: "digest", contentVersion: 2, weight: 4 },
    { id: "holdout", contentVersion: 1, weight: 3, holdout: true },
  ],
});
const variant = (subjectId: string) => assignVariant(experiment, { tenantId, subjectId });
const choice = (subjectId: string) => ({
  tenantId,
  subjectId,
  brandId: "paper",
  channel: "email",
  purpose: "updates",
  listId: "weekly",
});
function activityStats(events: BusinessEvent[]) {
  const count = (type: string) =>
    new Set(
      events
        .filter(
          (e) => e.type === type && !e.data.machine && !e.data.bot && Number(e.data.issue) <= 12,
        )
        .map((e) => e.data.issue),
    ).size;
  return { opens: count("issue.open"), clicks: count("issue.click") };
}
const active = compileSegment<Stats>({
  tenantId,
  id: "engaged",
  revision: 1,
  dynamic: {
    activity: [
      { type: "issue.open", threshold: "8" },
      { type: "issue.click", threshold: "2" },
    ].map((item) => ({
      ...item,
      measure: "count",
      operator: "gte",
      withinMs: 30 * day,
      accept: (e) => !e.data.machine && !e.data.bot && Number(e.data.issue) <= 12,
      distinct: (e) => (typeof e.data.issue === "number" ? String(e.data.issue) : null),
    })),
  },
});

export async function createAudience() {
  const clock = fakeClock(origin);
  const db = await createTestEvents({ definitions, clock });
  const { executor } = db;
  const activity = db.events.forTenant(tenantId);
  const consent = createPostgresConsent({ executor });
  try {
    await consent.migrate();
    for (const migrations of [campaigns, segments, flows]) await migrate({ executor, migrations });
    await migrate({ executor, migrations: messaging, schema: defaultMessagingSchema });
    const sandbox = campaignMessaging(executor, {
      clock,
      capacity: { providerId: "controlled", maxConcurrent: 3, maxMessages: 100, windowMs: 60000 },
      check: async (tx, d) => {
        if (d.tenantId !== tenantId || !approvedEdition(d.payload, d.recipientId).template) {
          return { action: "skip", reason: "NOT_APPROVED" };
        }
        const result = await consent.inTransaction(tx).check(choice(d.recipientId));
        return result.allowed ? { action: "send" } : { action: "skip", reason: "OPT_OUT" };
      },
    });
    const mail = sandbox.forTenant(tenantId);
    const flow = createWorkflows({
      actorId: "editor",
      context: undefined,
      clock,
      store: postgresWorkflowsStore(executor),
      authorize: ({ actor }) => actor.tenantId === tenantId && actor.actorId === "editor",
      registry: [
        defineAction({
          type: "segment.entered",
          version: 1,
          kind: "trigger",
          input: (data) => data,
          execute: ({ input }) => ({ output: input }),
          simulate: ({ input }) => ({ output: input }),
        }),
        defineAction({
          type: "mark",
          version: 1,
          kind: "action",
          capability: "segment.record",
          input: (data) => data,
          execute: ({ input }) => ({ output: { contact: input.subjectId! } }),
          simulate: ({ input }) => ({ output: input }),
        }),
      ],
    }).forTenant(tenantId);
    await flow.publish({
      draft: {
        definition: {
          schema: 1,
          id: "welcome",
          name: "Flag new readers",
          revision: "",
          mode: "automation",
          nodes: [
            { id: "start", name: "Entered", type: "segment.entered", version: 1, config: {} },
            { id: "mark", name: "Save", type: "mark", version: 1, config: {} },
          ],
          edges: [{ id: "next", source: "start", output: "out", target: "mark", input: "in" }],
        },
      },
      expectedRevision: "",
      key: "publish-v1",
    });
    const projection = postgresSegments({
      segment: active,
      executor,
      load: async (tx, subjectId) => {
        const { items, nextCursor } = await activity
          .inTransaction(tx)
          .list({ subjectId, limit: 500 });
        return {
          sourceVersion: items.length + 1,
          candidate: {
            tenantId,
            subjectId,
            record: activityStats(items),
            events: items,
            truncated: !!nextCursor,
          },
        };
      },
      enqueue: async (tx, change) => {
        await flow
          .inTransaction(tx)
          .accept(
            workflowTrigger(
              change,
              ["engaged", change.subjectId, change.generation, change.transition].join("-"),
            ),
          );
      },
    });
    const seed: Parameters<typeof activity.ingest>[0][number][] = [];
    for (const [index, p] of contacts.entries()) {
      await consent.record({
        ...choice(p.id),
        action: "subscribe",
        evidenceId: "form-" + p.id,
        eventId: "join-" + p.id,
        expectedRevision: 0,
        occurredAt: new Date(origin - 15 * day),
      });
      const event = (type: keyof typeof definitions, issue: number, data: JsonObject = {}) =>
        seed.push({
          type,
          version: 1,
          source: "archive",
          eventId: [p.id, issue, type].join("-"),
          subjectId: p.id,
          data: { issue, ...data },
          occurredAt: new Date(origin - (13 - issue) * day + (type === "issue.click" ? 60000 : 0)),
        });
      for (let issue = 1; issue <= 12; issue++) {
        // Record individual interactions. Counts and segments are computed from the persisted events.
        if ((index * 7 + issue * 3) % 13 < [12, 10, 8, 1, 9, 5, 11, 2, 7, 8, 6, 10][index]!) {
          event("issue.open", issue, { machine: index === 3 });
          if ((issue + index) % 3 === 0) event("issue.click", issue, { bot: index === 2 });
        }
      }
      event("trial.start", 1);
    }
    await activity.ingest(seed, { mode: "backfill" });
    await projection.rebuild(
      contacts.map((p) => p.id),
      clock.now(),
    );
    const acceptedCopy = new Map<string, string>();
    let review: CampaignRecord | undefined;
    let issued = 0;
    const receiptQueue = new Map<string, { mailbox: string; providerId: string }>();
    const list = async () => {
      const { items, nextCursor } = await activity.list({ limit: 500 });
      if (nextCursor) throw Error("Example data exceeded one page");
      return items;
    };
    async function rows(events: BusinessEvent[]) {
      const result = [];
      const recipients = review ? await mail.recipients({ ...review, limit: 50 }) : null;
      if (recipients?.next) throw new Error("Example audience exceeded one page");
      for (const person of contacts) {
        const recipient = recipients?.items.find((r) => r.recipientId === person.id);
        const approved =
          review && recipient ? approvedEdition(review.content.payload, person.id) : null;
        const stats = activityStats(events.filter((e) => e.subjectId === person.id));
        const policy = await consent.check(choice(person.id));
        result.push({
          ...person,
          ...stats,
          group: classify(stats, "r1").outcome,
          allowed: policy.allowed,
          consentRevision: policy.revision,
          variant: approved?.exposure.variantId ?? variant(person.id).id,
          exclusion: recipient?.exclusion ?? null,
          delivery: recipient?.receipt ?? recipient?.status ?? null,
          preview:
            review && recipient?.status === "queued"
              ? renderEdition(review.content.payload, person)
              : null,
          message: acceptedCopy.get(person.id) ?? null,
        });
      }
      return result;
    }
    async function state() {
      const items = await list();
      const report = createAnalytics({
        tenantId,
        events: items,
        policyVersion: "last-human",
        from: new Date(origin - 15 * day),
        to: clock.now(),
        asOf: clock.now(),
      });
      const attribution = report.attribute({
        model: "last",
        conversion: "trial.convert",
        conversionId: (e) => e.subjectId,
        touches: [
          { type: "issue.click", kind: "click", channel: "email", windowMs: 7 * day },
          { type: "issue.open", kind: "open", channel: "email", windowMs: day },
        ],
      });
      const funnel = report.funnel({ steps: ["trial.start", "trial.convert"], windowMs: 21 * day });
      const measurement = report.experiment({
        experiment,
        exposure: "test.exposure",
        conversion: "trial.convert",
        conversionId: (e) => e.subjectId,
      });
      const buckets = bucketDays({
        start: "2026-09-01",
        end: "2026-09-13",
        bucket: "day",
        limit: 12,
      });
      const series = alignSeries({
        buckets,
        rows: buckets.map((_, i) => ({
          at: new Date(origin - (12 - i) * day).toISOString().slice(0, 10),
          value: items.filter(
            (e) => e.type === "issue.open" && e.data.issue === i + 1 && !e.data.machine,
          ).length,
        })),
        missing: 0,
      });
      return {
        rows: await rows(items),
        series,
        volume: items.length,
        experiment: {
          exposures: measurement.variants.reduce((count, variant) => count + variant.subjects, 0),
          holdouts: measurement.variants.find((v) => v.holdout)?.subjects ?? 0,
          conversions: measurement.variants.reduce(
            (count, variant) => count + variant.conversions,
            0,
          ),
          decision: measurement.decision,
          winner: measurement.winner,
        },
        workflowRuns: (await flow.runs({ limit: 50 })).items.length,
        campaign: review ? await mail.get(review) : null,
        outstanding: receiptQueue.size,
        conversions: funnel.completed,
        attributed: attribution.attributed,
      };
    }
    async function interact(input: {
      action: string;
      subjectId?: string;
      revision?: string;
      consentRevision?: number;
    }) {
      const { action, subjectId, revision } = input;
      clock.advance(1000);
      if (action === "interaction" && !review && subjectId && people.has(subjectId)) {
        const existing = await activity.list({ subjectId, limit: 500 });
        const issues = new Set(
          existing.items
            .filter((e) => e.type === "issue.open" && !e.data.machine)
            .map((e) => e.data.issue),
        );
        const issue = Array.from({ length: 12 }, (_, i) => i + 1).find((i) => !issues.has(i));
        if (!issue) throw Error("Every issue is open");
        await executor.transaction(async (tx) => {
          const types = ["issue.open", "issue.click"] as const;
          await activity.inTransaction(tx).ingest(
            types.map((type) => ({
              type,
              version: 1,
              source: "preview",
              eventId: [subjectId, issue, type].join("-"),
              subjectId,
              occurredAt: clock.now(),
              data: { issue },
            })),
            { mode: "live" },
          );
          await projection.inTransaction(tx).refresh(subjectId, clock.now(), "live");
        });
      } else if (action === "unsubscribe" || action === "subscribe") {
        if (!subjectId || !people.has(subjectId)) throw Error("Unknown contact");
        const target = choice(subjectId);
        const { consentRevision } = input;
        const update = {
          ...target,
          eventId: "preference-" + ++issued,
          evidenceId: "form-" + issued,
          occurredAt: clock.now(),
        };
        if (action === "subscribe" && consentRevision === undefined)
          throw new Error("Missing reviewed preference revision");
        const saved =
          action === "unsubscribe"
            ? await consent.record({ ...update, action: "unsubscribe" })
            : await consent.record({
                ...update,
                action: "resubscribe",
                expectedRevision: consentRevision!,
              });
        if (saved.status !== "recorded")
          throw new Error("Refresh and review the current preference");
      } else if (action === "review" && !review) {
        const frozen = await projection.freeze(clock.now(), contacts.length);
        const events = await list();
        const sample = preview(
          active,
          contacts.map((person) => {
            const history = events.filter((e) => e.subjectId === person.id);
            return {
              tenantId,
              subjectId: person.id,
              record: activityStats(history),
              events: history,
            };
          }),
          clock.now(),
        );
        if (
          JSON.stringify(sample.recipients.map((r) => r.recipientId).sort()) !==
          JSON.stringify(frozen.recipients.map((r) => r.recipientId).sort())
        )
          throw Error("Rebuild required");
        const recipients = [];
        for (const { recipientId } of frozen.recipients) {
          const permission = await consent.check(choice(recipientId));
          const excluded = variant(recipientId).holdout || !permission.allowed;
          recipients.push(
            excluded
              ? { recipientId, exclusion: permission.allowed ? "HOLDOUT" : "OPT_OUT" }
              : { recipientId },
          );
        }
        if (!recipients.some((row) => !row.exclusion)) throw new Error("No eligible readers");
        const payload = editionPayload(
          experiment,
          tenantId,
          recipients.map((r) => people.get(r.recipientId)!),
        );
        review = await mail.review({
          subjectId: "issue-13",
          recipients,
          sendAt: clock.now(),
          expiresAt: new Date(origin + day),
          content: {
            channel: "email",
            topic: "weekly",
            payload,
          },
        });
      } else if (action === "confirm" && review && revision === review.revision) {
        const snapshot = review;
        if ((await mail.get(snapshot))?.status !== "review")
          throw Error("Edition already confirmed");
        await executor.transaction(async (tx) => {
          await mail.inTransaction(tx).confirm(snapshot);
          const page = await mail.inTransaction(tx).recipients({ ...snapshot, limit: 50 });
          for (const row of page.items) {
            if (row.exclusion === "OPT_OUT") continue;
            const { exposure } = approvedEdition(snapshot.content.payload, row.recipientId);
            if (!(await consent.inTransaction(tx).check(choice(row.recipientId))).allowed) continue;
            await activity.inTransaction(tx).ingest(
              [
                {
                  source: "studio",
                  subjectId: row.recipientId,
                  eventId: "exposure-" + row.recipientId,
                  type: "test.exposure",
                  version: 1,
                  occurredAt: clock.now(),
                  data: exposure,
                },
              ],
              { mode: "live" },
            );
          }
        });
        await sandbox.run({
          concurrency: 1,
          limit: 50,
          send: async (d) => {
            const ref = { mailbox: "controlled", providerId: d.id };
            if (!acceptedCopy.has(d.recipientId))
              acceptedCopy.set(d.recipientId, renderEdition(d.payload, people.get(d.recipientId)!));
            receiptQueue.set(d.recipientId, ref);
            return { reference: ref };
          },
        });
        // Analytics uses an exclusive end time. Include opportunities recorded this tick.
        clock.advance(1);
      } else if (action === "receipts" && receiptQueue.size) {
        for (const [recipientId, reference] of receiptQueue) {
          const when = clock.now();
          await executor.transaction(async (tx) => {
            await mail.inTransaction(tx).receipt({ reference, status: "delivered" });
            const typeList: (keyof typeof definitions)[] = ["delivery.confirmed"];
            const position = contacts.findIndex((p) => p.id === recipientId);
            if (position % 3 !== 1) typeList.push("issue.click");
            if (position % 2 === 0) typeList.push("trial.convert");
            await activity.inTransaction(tx).ingest(
              typeList.map((type, i) => ({
                type,
                version: 1,
                source: "controlled",
                subjectId: recipientId,
                eventId: recipientId + "-" + type,
                occurredAt: new Date(+when + i),
                data: { issue: 13 },
              })),
              { mode: "live" },
            );
          });
          receiptQueue.delete(recipientId);
        }
        clock.advance(1000);
      } else throw Error("Action unavailable");
      return state();
    }
    return { state, interact, close: () => db.close() };
  } catch (error) {
    await db.close();
    throw error;
  }
}
