import { Readable } from "node:stream";
import { it, expect } from "vite-plus/test";
import { migrate } from "@makerkit/stack-kit/sql";
import { fakeClock } from "@makerkit/stack-kit/testing/clock";
import { createTestWorkflows } from "@makerkit/workflows-testing";
import { firstMatch, fail } from "@makerkit/workflows-core";
import {
  createWorkflows,
  type Action,
  type Workflow,
  type Data,
  type Options,
} from "@makerkit/workflows";
import { createBooking } from "@makerkit/booking";
import { memoryAdapter } from "@makerkit/booking/memory";
import { createApprovals } from "@makerkit/approvals";
import { migrations as approval, postgresApprovalsStore } from "@makerkit/approvals/postgres";
import { createConversations } from "@makerkit/conversations";
import {
  migrations as messages,
  postgresConversationsStore,
} from "@makerkit/conversations/postgres";
import { createSharedInbox } from "@makerkit/shared-inbox";
import { migrations as tickets, postgresSharedInboxStore } from "@makerkit/shared-inbox/postgres";
import { createNotifications } from "@makerkit/notifications";
import { migrations as alerts, postgresNotificationsStore } from "@makerkit/notifications/postgres";
import { createImports, defineImport } from "@makerkit/imports";
import { migrations as uploads, postgresImportsStore } from "@makerkit/imports/postgres";
import { createLimits, windows } from "@makerkit/limits";
import { migrations as caps, postgresLimitsStore } from "@makerkit/limits/postgres";
import { createUsageMeter } from "@makerkit/usage-metering";
import { migrations as usage, postgresUsageStore } from "@makerkit/usage-metering/postgres";
import { createEntitlements } from "@makerkit/entitlements";

function text(value: unknown) {
  return typeof value === "string" ? value : fail("INVALID_INPUT");
}
type Step = Action<null>;
const action = (type: string, execute: Step["execute"], options: Partial<Step> = {}): Step => ({
  type,
  kind: "action",
  version: 1,
  execute,
  transactional: true,
  ...options,
});
const ports =
  (...names: string[]) =>
  () => ({
    inputs: [{ id: "in" }],
    outputs: names.map((id, i) => ({ id, fallback: i === names.length - 1 })),
  });
it("runs booking, approval, support and import recipes with tenant capacity and metering", async () => {
  const db = await createTestWorkflows({ schema: "automation" });
  const { executor } = db,
    tenantId = "studio";
  const clock = fakeClock("2027-01-11T08:00:00Z");
  try {
    for (const migrations of [approval, messages, tickets, alerts, uploads, caps, usage])
      await migrate({ executor, migrations });
    const plan = createEntitlements({
      plans: [{ id: "team", revision: "a", allowances: { automations: 20 } }],
    });
    const feature = plan.forTenant(tenantId).check({
      feature: "automations",
      subscription: { tenantId, planId: "team", revision: "a", status: "active" },
    });
    const limits = createLimits({
      store: postgresLimitsStore(executor),
      meters: { runs: { window: windows.calendarMonth("UTC") } },
      allowances: [
        { source: "plan", limits: { runs: feature.status === "allowed" ? feature.cap : 0 } },
      ],
    });
    const meter = createUsageMeter({ store: postgresUsageStore(executor) });
    const quota: NonNullable<Options<null>["quota"]> = async ({
      tx,
      runId,
      status,
      operation,
      generation,
    }) => {
      if (!tx) fail("INVALID_INPUT");
      const runs = limits.inTransaction(tx).forTenant(tenantId).meter("runs");
      const key = runId + "/" + generation;
      if (operation === "reserve") {
        await runs.reserve({ key, quantity: 1, holdMs: 600000 });
        return;
      }
      if (status !== "completed") {
        await runs.release({ key });
        return;
      }
      await runs.settle({ key, quantity: 1 });
      await meter
        .inTransaction(tx)
        .forTenant(tenantId)
        .record({ meter: "runs", key: runId, quantity: 1n });
    };
    async function recipe(
      id: string,
      steps: Step[],
      edges: [string, string, string?][],
      configs: Record<string, Data> = {},
    ) {
      const registry = [
        action(id, ({ input }) => ({ output: input }), { kind: "trigger" }),
        ...steps,
      ];
      const definition: Workflow = {
        schema: 1,
        id,
        name: id,
        mode: "automation",
        revision: "",
        nodes: registry.map(({ type }) => ({
          id: type,
          name: type,
          type,
          version: 1,
          config: configs[type] ?? {},
        })),
        edges: edges.map(([source, target, output = "out"], i) => ({
          source,
          target,
          output,
          input: "in",
          id: "e" + i,
        })),
      };
      const client = createWorkflows({
        clock,
        store: db.store,
        registry,
        actorId: "service",
        context: null,
        authorize: ({ actor }) => actor.tenantId === tenantId && feature.status === "allowed",
        quota,
      }).forTenant(tenantId);
      await client.publish({ draft: { definition }, key: id, expectedRevision: "" });
      async function start(key: string, input: Data) {
        const event = {
          type: id,
          key,
          input,
          version: 1,
          sourceId: key,
          eventTime: clock.now().toISOString(),
        };
        const [run] = await client.accept(event);
        expect(await client.accept(event)).toEqual([run]);
        await client.drive(run!);
        return client.run(run!);
      }
      return { client, start };
    }
    const notices = createNotifications({ store: postgresNotificationsStore(executor) }).forTenant(
      tenantId,
    );
    const notify = (type: string, recipientId: string) =>
      action(type, async ({ tx, executionKey }) => {
        await notices.inTransaction(tx!).publish({
          key: executionKey,
          recipientId,
          topic: "operations",
          defaults: { inbox: true, email: false },
          title: "Review required",
          body: "Open the team queue.",
        });
        return {};
      });
    const booking = createBooking({ clock, adapter: memoryAdapter({ clock }) }).forTenant(tenantId);
    const { id: resourceId } = await booking.resources.create({ kind: "person", name: "Operator" });
    await booking.schedules.create({
      name: "Hours",
      resourceId,
      timeZone: "UTC",
      isDefault: true,
      rules: [{ weekday: 1, start: "09:00", end: "18:00" }],
    });
    const { id: bookingTypeId } = await booking.bookingTypes.create({
      name: "Visit",
      durationMinutes: 30,
      assignments: [{ resourceId }],
    });
    const reminders = await recipe(
      "booked",
      [
        action(
          "pause",
          ({ input, config }) => ({
            wait: {
              kind: "timer",
              until: new Date(
                Date.parse(text(input.start)) - Number(config.minutes) * 60000,
              ).toISOString(),
            },
          }),
          { kind: "delay" },
        ),
        action(
          "check",
          async ({ input }) => {
            const current = await booking.bookings.get({ id: text(input.id) });
            return {
              port:
                current.status === "confirmed" &&
                current.startsAt === input.start &&
                current.version === input.version
                  ? "current"
                  : "obsolete",
            };
          },
          { kind: "condition", ports: ports("current", "obsolete") },
        ),
        notify("remind", "operator"),
        action("skip", () => ({})),
      ],
      [
        ["booked", "pause"],
        ["pause", "check"],
        ["check", "remind", "current"],
        ["check", "skip", "obsolete"],
      ],
      { pause: { minutes: 30 } },
    );
    for (const hour of [10, 11, 12]) {
      const appointment = await booking.bookings.create({
        bookingTypeId,
        startsAt: "2027-01-11T" + hour + ":00:00Z",
        attendees: [{ name: "Ann", email: "ann@example.test", timeZone: "UTC" }],
        idempotencyKey: "visit" + hour,
      });
      const { id, startsAt, version } = appointment;
      const run = await reminders.start(id, { id, start: startsAt, version });
      expect(run.status).toBe("waiting");
      if (hour === 10)
        await booking.bookings.cancel(
          { id, idempotencyKey: "cancel" },
          { expectedVersion: version },
        );
      if (hour === 11)
        await booking.bookings.reschedule(
          { id, startsAt: "2027-01-11T15:00:00Z", idempotencyKey: "move" },
          { expectedVersion: version },
        );
      clock.set(run.wait!.until);
      expect((await reminders.client.drive(run.id)).status).toBe("completed");
      expect((await reminders.client.run(run.id)).node).toBe(hour === 12 ? "remind" : "skip");
    }
    expect(await notices.forRecipient("operator").unreadCount()).toBe(1);

    const approvals = createApprovals({
      store: postgresApprovalsStore(executor),
      definitions: { purchase: { decisions: ["approved", "rejected"] } },
      authorize: ({ operation, actor, approval, target }) =>
        operation === "request"
          ? actor.actorId === "service" && target === "manager"
          : actor.actorId === approval?.assigneeId,
    }).forTenant(tenantId);
    const purchase = await recipe(
      "purchase",
      [
        action(
          "threshold",
          ({ input, config }) => ({
            port: Number(input.amount) >= Number(config.minimum) ? "large" : "small",
          }),
          { kind: "condition", ports: ports("large", "small") },
        ),
        action(
          "review",
          async ({ runId, tx, now }) => {
            const { approval } = await approvals.inTransaction(tx!).request({
              type: "purchase",
              key: "review",
              subjectId: runId,
              actorId: "service",
              assigneeId: "manager",
              subjectVersion: "1",
            });
            return {
              wait: {
                kind: "approval",
                subject: approval.id,
                revision: String(approval.revision),
                until: new Date(Date.parse(now) + 60000).toISOString(),
                timeoutPort: "expired",
              },
            };
          },
          { kind: "approval", ports: ports("approved", "rejected", "expired") },
        ),
        ...["allow", "deny", "expired", "automatic"].map((t) => action(t, () => ({}))),
      ],
      [
        ["purchase", "threshold"],
        ["threshold", "review", "large"],
        ["threshold", "automatic", "small"],
        ["review", "allow", "approved"],
        ["review", "deny", "rejected"],
        ["review", "expired", "expired"],
      ],
      { threshold: { minimum: 500 } },
    );
    expect((await purchase.start("desk", { amount: 100 })).node).toBe("automatic");
    for (const decision of ["approved", "rejected", "expired"] as const) {
      const run = await purchase.start(decision, { amount: 600 });
      const wait = run.wait;
      if (!wait || wait.kind !== "approval") throw Error("missing wait");
      if (decision === "expired") clock.advance(61000);
      else {
        const decide = (actorId: string) =>
          executor.transaction(async (tx) => {
            const result = await approvals.inTransaction(tx).decide({
              actorId,
              approvalId: wait.subject,
              type: "purchase",
              subjectId: run.id,
              expectedRevision: Number(wait.revision),
              key: decision,
              decision,
            });
            if (
              result.status === "stale" ||
              result.approval.subjectVersion !== "1" ||
              result.approval.decision !== decision
            )
              fail("CONFLICT");
            return purchase.client.inTransaction(tx).signal({
              runId: run.id,
              node: "review",
              subject: wait.subject,
              revision: wait.revision,
              port: decision,
            });
          });
        await expect(decide("guest")).rejects.toThrow();
        expect((await decide("manager")).status).toBe("accepted");
        expect((await decide("manager")).status).toBe("duplicate");
      }
      await purchase.client.drive(run.id);
      expect((await purchase.client.run(run.id)).node).toBe(
        { approved: "allow", rejected: "deny", expired: "expired" }[decision],
      );
    }
    const conversations = createConversations({
      store: postgresConversationsStore(executor),
      authorize: () => "staff",
    });
    const inbox = createSharedInbox({
      conversations,
      store: postgresSharedInboxStore(executor),
      authorize: () => true,
      enqueueReply: async () => {
        throw Error("No outgoing mail");
      },
    }).forTenant(tenantId);
    const queues = ["billing", "technical", "general"];
    const support = await recipe(
      "received",
      [
        action(
          "route",
          ({ input }) => ({
            port: firstMatch(
              [
                { when: "refund", port: "billing" },
                { when: "error", port: "technical" },
              ],
              (word) => text(input.category).includes(word),
              "general",
            ),
          }),
          { kind: "branch", ports: ports(...queues) },
        ),
        ...queues.flatMap((assigneeId) => [
          action(assigneeId, async ({ tx, input, executionKey }) => {
            const agent = { conversationId: text(input.id), actorId: "service" };
            const joined = inbox.inTransaction(tx!);
            const ticket = await joined.get(agent);
            if (!ticket) fail("NOT_FOUND");
            const result = await joined.execute({
              ...agent,
              type: "assign",
              assigneeId,
              key: executionKey,
              expectedRevision: ticket.revision,
            });
            if (result.status !== "applied" && result.status !== "duplicate") fail("CONFLICT");
            return {};
          }),
          notify("notify-" + assigneeId, assigneeId),
        ]),
      ],
      [
        ["received", "route"],
        ...queues.map((q): [string, string, string] => ["route", q, q]),
        ...queues.map((q): [string, string] => [q, "notify-" + q]),
      ],
    );
    for (const [i, category] of ["refund error", "error", "other"].entries()) {
      const agent = { actorId: "service", conversationId: "case-" + i };
      await inbox.open(agent, { type: "case", id: agent.conversationId });
      await inbox.execute({ ...agent, type: "receive", body: "Help", key: "message-" + i });
      expect(
        (await support.start(agent.conversationId, { id: agent.conversationId, category })).status,
      ).toBe("completed");
      expect((await inbox.get(agent))?.assigneeId).toBe(queues[i]);
      expect(await notices.forRecipient(queues[i]!).unreadCount()).toBe(1);
    }

    const definition = defineImport({
      revision: "v1",
      entities: { customer: { externalKey: "ID", columns: { name: "Name" } } },
    });
    const imports = createImports({
      store: postgresImportsStore(executor),
      definition,
      host: {
        authorize: async () => true,
        lookup: async () => null,
        inspect: async () => ({ action: "rejected", reason: "INVALID_NAME" }),
        write: async () => {
          throw Error("Rejected rows cannot write");
        },
      },
    }).forTenant(tenantId, { actorId: "admin" });
    await imports.stage("customers", [
      {
        entity: "customer",
        file: "customers.csv",
        bytes: Readable.from([Buffer.from("ID,Name\n1,?\n")]),
      },
    ]);
    await imports.preview("customers");
    await imports.runBatch({ runId: "customers", checkpoint: 0, size: 10 });
    const summary = await imports.report("customers");
    expect(summary.status).toBe("complete");
    const report = await recipe(
      "uploaded",
      [
        action(
          "inspect",
          ({ input }) => ({ port: Number(input.rejected) > 0 ? "failed" : "clean" }),
          { kind: "condition", ports: ports("failed", "clean") },
        ),
        notify("alert", "admin"),
        action("done", () => ({})),
      ],
      [
        ["uploaded", "inspect"],
        ["inspect", "alert", "failed"],
        ["inspect", "done", "clean"],
      ],
    );
    expect((await report.start("customers", { rejected: summary.counts.rejected })).status).toBe(
      "completed",
    );
    expect(await notices.forRecipient("admin").unreadCount()).toBe(1);
    expect(
      (
        await meter
          .forTenant(tenantId)
          .total({ meter: "runs", from: "2020-01-01T00:00:00Z", to: "2035-01-01T00:00:00Z" })
      ).events,
    ).toBe(11n);
  } finally {
    await db.close();
  }
});
