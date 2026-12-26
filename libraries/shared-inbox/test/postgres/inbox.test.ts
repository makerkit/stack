import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createApprovals, isApprovalsError } from "@makerkit/approvals";
import {
  migrations as approvalsMigrations,
  postgresApprovalsStore,
} from "@makerkit/approvals/postgres";
import { migrations as conversationsMigrations } from "@makerkit/conversations/postgres";
import { checkSchema, migrate, plan } from "@makerkit/stack-kit/sql";
import type { SqlExecutor, TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";
import pg from "pg";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { bindReplyApprovals, createSharedInbox } from "../../src/index.ts";
import type { CommandResult, Draft, InboxAuthorization } from "../../src/index.ts";
import { migrations, postgresSharedInboxStore, sharedInboxMigrations } from "../../src/postgres.ts";
import { describeSchema, upgradeSql } from "../fixtures/catalog.ts";
import { databaseUrl, describeWithDatabase, SchemaJanitor } from "./environment.ts";
import { conversationsOn, migrateBoth, observed } from "./support.ts";

const applied = (result: CommandResult) => {
  if (result.status !== "applied" && result.status !== "duplicate") {
    throw new Error(`Expected an applied command, got ${result.status}`);
  }
  return result;
};

describeWithDatabase("Shared Inbox on PostgreSQL", () => {
  const janitor = new SchemaJanitor();
  let pool: pg.Pool;
  let root: TransactionalSqlExecutor;

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: databaseUrl, max: 8 });
    root = fromPg(pool);
  });
  afterAll(async () => {
    await janitor.drop(root);
    await pool.end();
  });

  test("work-order threads and support inbox races share one conversation model", async () => {
    // Non-default schemas for all three libraries.
    const schemas = {
      conversations: janitor.name("Conv_Inbox"),
      inbox: janitor.name("Inbox_Main"),
      approvals: janitor.name("Approvals_Inbox"),
    };
    await migrateBoth(root, schemas);
    await migrate({ executor: root, migrations: approvalsMigrations, schema: schemas.approvals });
    const host = janitor.name("inbox_host");
    await root.query(
      `CREATE SCHEMA "${host}";
       CREATE TABLE "${host}".outgoing (message_id text PRIMARY KEY);
       CREATE TABLE "${host}".approval_links (
         tenant_id text, conversation_id text, draft_id text, subject_id text, approval_id text NOT NULL,
         PRIMARY KEY (tenant_id, conversation_id, draft_id));`,
      [],
    );

    let beforeConversationLock: (() => void) | undefined;
    const executor = observed(root, (text) => {
      if (
        text.includes(`"${schemas.conversations}"."conversation"`) &&
        text.includes("FOR UPDATE")
      ) {
        beforeConversationLock?.();
      }
    });
    const rows = async <R>(tx: SqlExecutor, text: string, params: unknown[] = []) =>
      (await tx.query<R>(text, params)).rows;

    const staff = (actorId: string) => ["agent", "supervisor", "bot"].includes(actorId);
    const conversationsService = conversationsOn(
      executor,
      schemas.conversations,
      ({ actor, operation, conversationId }) => {
        if (actor.actorId === "context-bot") return operation === "context" ? "staff" : "denied";
        if (actor.tenantId !== "tenant") return "denied";
        if (staff(actor.actorId)) return "staff";
        return actor.actorId === "customer" && ["support", "chat"].includes(conversationId)
          ? "participant"
          : "denied";
      },
    );
    const conversations = conversationsService.forTenant("tenant");

    const internal = { conversationId: "maintenance", actorId: "agent" };
    expect(await conversations.create(internal, { type: "work-order", id: "42" })).toEqual({
      status: "created",
      id: "maintenance",
    });
    const parent = await conversations.append({
      ...internal,
      visibility: "staff",
      key: "work-note",
      body: "Check the pump.",
    });
    if (parent.status !== "appended") throw new Error("parent not appended");
    await conversations.append({
      ...internal,
      visibility: "staff",
      key: "follow-up",
      body: "Checked.",
      replyTo: parent.messageId,
    });
    expect((await conversations.page(internal))?.items[1]?.replyTo).toBe(parent.messageId);
    expect(await conversations.page({ ...internal, actorId: "customer" })).toBeNull();

    const chatCustomer = { conversationId: "chat", actorId: "customer" };
    const chatBot = { conversationId: "chat", actorId: "bot" };
    await conversations.create(
      { conversationId: "chat", actorId: "agent" },
      { type: "chat", id: "1" },
    );
    await conversations.append({
      ...chatCustomer,
      key: "question",
      body: "Help?",
      visibility: "shared",
    });
    const turn = await conversations.publicContext(chatBot);
    const answer = {
      ...chatBot,
      key: "generation-42",
      body: "Yes",
      visibility: "shared" as const,
      expectedRevision: turn?.revision ?? -1,
    };
    expect((await conversations.append(answer)).status).toBe("appended");
    expect((await conversations.append(answer)).status).toBe("duplicate");
    const nextTurn = await conversations.publicContext(chatBot);
    await conversations.append({
      ...chatCustomer,
      key: "more",
      body: "Tomorrow.",
      visibility: "shared",
    });
    expect(
      (
        await conversations.append({
          ...answer,
          key: "generation-43",
          expectedRevision: nextTurn?.revision ?? -1,
        })
      ).status,
    ).toBe("stale");
    for (let index = 0; index < 52; index++) {
      await conversations.append({
        ...chatCustomer,
        key: `turn-${index}`,
        body: `Turn ${index}`,
        visibility: "shared",
      });
    }
    const contextBot = { ...chatBot, actorId: "context-bot" };
    const tail = await conversations.publicContext(contextBot);
    expect(tail?.items.at(-1)?.body).toBe("Turn 51");
    expect(await conversations.page(contextBot)).toBeNull();
    const earlier = await conversations.publicContext(contextBot, {
      cursor: tail?.nextCursor ?? null,
    });
    expect(earlier?.revision).toBe(tail?.revision);
    expect((earlier?.items.length ?? 0) + (tail?.items.length ?? 0)).toBe(55);

    // Approvals for draft review, joined to the inbox transaction through the bridge.
    let failQueue = false;
    let rejectDecision = false;
    const approvals = createApprovals({
      store: postgresApprovalsStore(executor, { schema: schemas.approvals }),
      definitions: { inbox_reply: { decisions: ["approved", "rejected"] } },
      authorize: ({ actor, operation }) =>
        actor.tenantId === "tenant" &&
        (operation === "request"
          ? actor.actorId === "bot"
          : actor.actorId === "agent" && !rejectDecision),
    });
    const draftKey = (draft: Draft) => [draft.tenantId, draft.conversationId, draft.id];
    const subjectId = (draft: Draft) =>
      createHash("sha256")
        .update(JSON.stringify(draftKey(draft)))
        .digest("hex");
    const review = bindReplyApprovals({
      type: "inbox_reply",
      prepare: async (_tx, draft) => ({
        subjectId: subjectId(draft),
        actorId: draft.authorId,
        assigneeId: "agent",
      }),
      async getLink(tx, draft) {
        const [row] = await rows<{ approvalId: string; subjectId: string }>(
          tx,
          `SELECT approval_id AS "approvalId", subject_id AS "subjectId" FROM "${host}".approval_links
           WHERE (tenant_id, conversation_id, draft_id)=($1,$2,$3)`,
          draftKey(draft),
        );
        return row ?? null;
      },
      async saveLink(tx, draft, link) {
        await rows(tx, `INSERT INTO "${host}".approval_links VALUES ($1,$2,$3,$4,$5)`, [
          ...draftKey(draft),
          link.subjectId,
          link.approvalId,
        ]);
      },
      forTenant(tenantId, tx) {
        const client = approvals.forTenant(tenantId).inTransaction(tx);
        return {
          async request(input) {
            return (await client.request({ ...input, type: "inbox_reply", key: "request" }))
              .approval;
          },
          async decide(input) {
            const result = await client.decide({
              ...input,
              type: "inbox_reply",
              key: "decide",
              expectedRevision: 0,
            });
            if (result.status === "stale") throw new Error("Approval changed concurrently");
          },
        };
      },
    });

    const authorize = async ({ actor, tx, ...request }: InboxAuthorization) => {
      if (actor.tenantId !== "tenant") return false;
      if (request.operation !== "receive") return staff(actor.actorId);
      const [ticket] = await rows<{ assignee_id: string | null }>(
        tx,
        `SELECT assignee_id FROM "${schemas.inbox}".ticket WHERE tenant_id=$1 AND conversation_id=$2`,
        [actor.tenantId, request.conversationId],
      );
      return actor.actorId === "customer" && ticket?.assignee_id !== "restricted";
    };
    const hostOptions = {
      conversations: conversationsService,
      store: postgresSharedInboxStore(executor, { schema: schemas.inbox }),
      authorize,
      async enqueueReply({ messageId, tx }: { messageId: string; tx: SqlExecutor }) {
        if (failQueue) throw new Error("Outbox unavailable");
        await rows(tx, `INSERT INTO "${host}".outgoing VALUES ($1)`, [messageId]);
      },
    };
    const service = createSharedInbox({ ...hostOptions, approvals: review });
    const inbox = service.forTenant("tenant");
    const outgoing = async () => (await rows(root, `SELECT * FROM "${host}".outgoing`)).length;

    const actor = { conversationId: "support", actorId: "agent" };
    const customer = { ...actor, actorId: "customer" };
    expect(await inbox.open(actor, { type: "case", id: "42" })).toEqual({
      status: "created",
      id: "support",
    });
    const inbound = {
      ...customer,
      type: "receive" as const,
      key: "provider-1",
      body: "It is leaking.",
    };
    expect((await inbox.execute(inbound)).status).toBe("applied");
    expect((await inbox.execute(inbound)).status).toBe("duplicate");
    const note = applied(
      await inbox.execute({
        ...actor,
        type: "note",
        key: "private",
        expectedRevision: 1,
        body: "Internal only.",
      }),
    );
    expect(await conversations.revision(customer)).toBeNull();
    expect((await conversations.page(customer))?.items.map((row) => row.body)).toEqual([
      "It is leaking.",
    ]);
    expect(
      (
        await inbox.execute({
          ...actor,
          type: "reply",
          key: "leak",
          expectedRevision: 2,
          conversationRevision: 2,
          body: "Hidden parent",
          replyTo: note.messageId ?? "",
        })
      ).status,
    ).toBe("invalid_parent");

    expect(
      (
        await inbox.execute({
          ...actor,
          type: "assign",
          key: "assign",
          expectedRevision: 2,
          assigneeId: "agent",
        })
      ).status,
    ).toBe("applied");
    expect((await inbox.get(actor))?.assigneeId).toBe("agent");
    const reply = {
      ...actor,
      type: "reply" as const,
      expectedRevision: 3,
      conversationRevision: 2,
      body: "We will check it.",
    };
    failQueue = true;
    await expect(inbox.execute({ ...reply, key: "reply-a" })).rejects.toThrow("Outbox unavailable");
    expect((await inbox.get(actor))?.revision).toBe(3);
    expect((await conversations.page(customer))?.items).toHaveLength(1);
    failQueue = false;
    // Two different replies from the same revision race on independent connections.
    const replies = [
      { ...reply, key: "reply-a" },
      { ...reply, key: "reply-b", actorId: "supervisor" },
    ];
    const raced = await Promise.all(replies.map((input) => inbox.execute(input)));
    expect(raced.map((item) => item.status).sort()).toEqual(["applied", "stale"]);
    const winner = replies[raced.findIndex((result) => result.status === "applied")];
    if (!winner) throw new Error("no winner");
    expect((await inbox.execute(winner)).status).toBe("duplicate");
    expect(await inbox.get(actor)).toMatchObject({
      state: "waiting_for_customer",
      waitingSince: null,
    });
    expect((await inbox.get(actor))?.firstResponseAt).toMatch(/Z$/);
    expect(await outgoing()).toBe(1);
    expect(
      (await inbox.execute({ ...actor, type: "close", expectedRevision: 4, key: "close" })).status,
    ).toBe("applied");
    expect(
      (await inbox.execute({ ...inbound, key: "provider-2", body: "Still leaking." })).status,
    ).toBe("applied");
    expect((await inbox.get(actor))?.state).toBe("waiting_for_team");
    expect(await conversations.message(customer, note.messageId ?? "")).toBeNull();
    expect((await inbox.list(actor, { state: "waiting_for_team" }))?.items).toHaveLength(1);
    expect(await inbox.list(customer, { state: "waiting_for_team" })).toBeNull();
    expect(await service.forTenant("another").get(actor)).toBeNull();

    const bot = { ...actor, actorId: "bot" };
    const context = await conversations.publicContext(bot);
    expect(context?.items.some((message) => message.body === "Internal only.")).toBe(false);
    const prior = await inbox.get(actor);
    await conversations.append({
      ...customer,
      key: "direct-update",
      body: "It has spread.",
      visibility: "shared",
    });
    expect(
      (
        await inbox.execute({
          ...actor,
          key: "stale-direct",
          type: "reply",
          expectedRevision: prior?.revision ?? -1,
          conversationRevision: context?.revision ?? -1,
          body: "Old answer",
        })
      ).status,
    ).toBe("stale");

    const latest = await conversations.publicContext(bot);
    expect(
      (
        await inbox.execute({
          ...bot,
          type: "propose",
          key: "draft-1",
          body: "Suggested answer",
          expectedRevision: prior?.revision ?? -1,
          conversationRevision: latest?.revision ?? -1,
        })
      ).status,
    ).toBe("applied");
    expect((await inbox.draft(actor, "draft-1"))?.status).toBe("pending");
    expect(
      (
        await inbox.list(actor, {
          state: "waiting_for_team",
          assigneeId: "agent",
          pendingReview: true,
        })
      )?.items.map((ticket) => ticket.conversationId),
    ).toEqual(["support"]);
    expect((await inbox.pendingDrafts(actor))?.items).toHaveLength(1);
    expect(await inbox.pendingDrafts(customer)).toBeNull();
    const underReview = await inbox.get(actor);
    await expect(
      inbox.execute({
        ...bot,
        type: "approve",
        key: "self-approve",
        draftId: "draft-1",
        expectedRevision: underReview?.revision ?? -1,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const approval = {
      ...actor,
      type: "approve" as const,
      key: "approve-1",
      draftId: "draft-1",
      body: "Human-edited answer",
      expectedRevision: underReview?.revision ?? -1,
    };
    rejectDecision = true;
    // An Approvals refusal rolls back the reply, the outbox job and the draft decision.
    const refused = await inbox.execute(approval).catch((error: unknown) => error);
    expect(isApprovalsError(refused, "NOT_FOUND")).toBe(true);
    expect((await inbox.draft(actor, "draft-1"))?.status).toBe("pending");
    expect(await outgoing()).toBe(1);
    rejectDecision = false;
    expect((await inbox.execute(approval)).status).toBe("applied");
    expect((await inbox.execute(approval)).status).toBe("duplicate");
    const draft = await inbox.draft(actor, "draft-1");
    const approvedMessageId = draft?.approvedMessageId ?? "";
    expect(draft?.decidedBy).toBe("agent");
    expect((await inbox.delivery(actor, approvedMessageId))?.status).toBe("queued");
    const report = { messageId: approvedMessageId, expectedRevision: 0, status: "failed" as const };
    expect(await inbox.reportDelivery(actor, report)).toEqual({ status: "recorded" });
    expect(await inbox.reportDelivery(actor, report)).toEqual({ status: "duplicate" });
    expect(
      await inbox.reportDelivery(actor, { ...report, expectedRevision: 1, status: "unknown" }),
    ).toEqual({
      status: "recorded",
    });
    expect(await inbox.reportDelivery(actor, { ...report, expectedRevision: 2 })).toEqual({
      status: "recorded",
    });
    const delayed = { ...report, expectedRevision: 1, status: "sent" as const, providerId: "old" };
    expect(await inbox.reportDelivery(actor, delayed)).toEqual({ status: "stale" });
    expect(
      await inbox.reportDelivery(actor, { ...delayed, expectedRevision: 3, providerId: "mail-1" }),
    ).toEqual({
      status: "recorded",
    });
    expect((await inbox.delivery(actor, approvedMessageId))?.revision).toBe(4);
    expect((await conversations.message(customer, approvedMessageId))?.body).toBe(
      "Human-edited answer",
    );
    const [decided] = await rows<{ decision: string }>(
      root,
      `SELECT decision FROM "${schemas.approvals}".approval WHERE subject_id=$1`,
      [draft ? subjectId(draft) : ""],
    );
    expect(decided?.decision).toBe("approved");
    expect(await outgoing()).toBe(2);

    const next = await conversations.publicContext(bot);
    const beforeHandoff = await inbox.get(actor);
    expect(
      (
        await inbox.execute({
          ...bot,
          type: "handoff",
          key: "needs-human",
          assigneeId: "agent",
          expectedRevision: beforeHandoff?.revision ?? -1,
        })
      ).status,
    ).toBe("applied");
    expect(await inbox.get(actor)).toMatchObject({
      state: "waiting_for_team",
      automationPaused: true,
    });
    expect(
      (await inbox.list(actor, { state: "waiting_for_team", assigneeId: "agent" }))?.items,
    ).toHaveLength(1);
    expect(
      (await inbox.list(actor, { state: "waiting_for_team", assigneeId: null }))?.items,
    ).toHaveLength(0);
    await inbox.execute({
      ...bot,
      type: "propose",
      key: "draft-2",
      body: "Second draft",
      expectedRevision: (await inbox.get(actor))?.revision ?? -1,
      conversationRevision: next?.revision ?? -1,
    });
    await conversations.append({
      ...customer,
      key: "after-draft",
      body: "More details.",
      visibility: "shared",
    });
    const currentRevision = (await inbox.get(actor))?.revision ?? -1;
    expect(
      (
        await inbox.execute({
          ...actor,
          type: "approve",
          key: "stale-approval",
          draftId: "draft-2",
          expectedRevision: currentRevision,
        })
      ).status,
    ).toBe("stale");
    expect(
      (
        await inbox.execute({
          ...actor,
          type: "reject",
          key: "reject-2",
          draftId: "draft-2",
          expectedRevision: currentRevision,
        })
      ).status,
    ).toBe("applied");

    const received = {
      ...customer,
      type: "receive" as const,
      key: "route1",
      body: "via email",
      source: { mailbox: "support", eventId: "provider-999" },
    };
    expect((await inbox.execute(received)).status).toBe("applied");
    expect((await inbox.execute({ ...received, key: "different-retry-key" })).status).toBe(
      "duplicate",
    );
    const other = { ...actor, conversationId: "other" };
    await inbox.open(other, { type: "case", id: "other" });
    const third = { ...actor, conversationId: "third" };
    await inbox.open(third, { type: "case", id: "third" });
    const unassignedQuery = {
      state: "waiting_for_team" as const,
      assigneeId: null,
      order: "oldest" as const,
      limit: 1,
    };
    const unassigned = await inbox.list(actor, unassignedQuery);
    expect(unassigned?.items[0]?.conversationId).toBe("other");
    expect(
      (await inbox.list(actor, { ...unassignedQuery, cursor: unassigned?.nextCursor ?? null }))
        ?.items[0]?.conversationId,
    ).toBe("third");
    expect((await inbox.execute({ ...received, conversationId: "other" })).status).toBe(
      "route_conflict",
    );

    const legacy = { ...inbound, key: "legacy-provider-2", body: "Legacy delivery" };
    const original = applied(await inbox.execute(legacy));
    const migrated = { ...legacy, source: { mailbox: "support", eventId: "provider-2" } };
    expect((await inbox.execute({ ...migrated, body: "Changed" })).status).toBe("key_conflict");
    const adopted = { ...original, status: "duplicate" };
    expect(await inbox.execute(migrated)).toEqual(adopted);
    expect(await inbox.execute({ ...migrated, key: "new-retry-key" })).toEqual(adopted);
    expect((await inbox.execute({ ...migrated, conversationId: "other" })).status).toBe(
      "route_conflict",
    );

    // Drafts proposed before the bridge was enabled get their approval link on decision.
    const native = createSharedInbox(hostOptions).forTenant("tenant");
    for (const [ticket, proposing] of [
      [actor, native],
      [other, inbox],
    ] as const) {
      const proposer = { ...ticket, actorId: "bot" };
      const pending = applied(
        await proposing.execute({
          ...proposer,
          type: "propose",
          key: "legacy-draft",
          body: "We are working on it.",
          expectedRevision: (await inbox.get(ticket))?.revision ?? -1,
          conversationRevision: (await conversations.revision(proposer)) ?? -1,
        }),
      );
      expect(
        (
          await inbox.execute({
            ...ticket,
            type: "reject",
            key: "reject-legacy",
            draftId: "legacy-draft",
            expectedRevision: pending.revision,
          })
        ).status,
      ).toBe("applied");
    }
    expect(
      await rows(
        root,
        `SELECT DISTINCT approval_id FROM "${host}".approval_links WHERE draft_id='legacy-draft'`,
      ),
    ).toHaveLength(2);

    // A reassignment that revokes intake serializes with a concurrent receive on the conversation lock.
    const awaitingLock = Promise.withResolvers<void>();
    const assignmentReady = Promise.withResolvers<void>();
    const reassign = executor.transaction(async (tx) => {
      const scoped = inbox.inTransaction(tx);
      const result = await scoped.execute({
        ...actor,
        type: "assign",
        key: "restrict-queue",
        assigneeId: "restricted",
        expectedRevision: (await scoped.get(actor))?.revision ?? -1,
      });
      expect(result.status).toBe("applied");
      beforeConversationLock = awaitingLock.resolve;
      assignmentReady.resolve();
      await awaitingLock.promise;
    });
    await assignmentReady.promise;
    const concurrentReceive = inbox.execute({ ...inbound, key: "restricted-inbound" });
    const [, authorization] = await Promise.allSettled([reassign, concurrentReceive]);
    beforeConversationLock = undefined;
    expect(authorization).toMatchObject({ status: "rejected", reason: { code: "NOT_FOUND" } });

    // Deleting the conversation cascades to the ticket; the inbound route survives it.
    await root.query(
      `DELETE FROM "${schemas.conversations}".conversation WHERE tenant_id=$1 AND id=$2`,
      ["tenant", actor.conversationId],
    );
    expect((await inbox.execute({ ...received, conversationId: "other" })).status).toBe(
      "route_conflict",
    );
    await inbox.open(actor, { type: "case", id: "regenerated" });
    expect((await inbox.execute(received)).status).toBe("route_conflict");
  });

  test("one command stamps lastActivityAt and waitingSince with the same database time", async () => {
    const schemas = {
      conversations: janitor.name("conv_clock"),
      inbox: janitor.name("inbox_clock"),
    };
    await migrateBoth(root, schemas);
    // Shadows clock_timestamp() with a version that advances at least 2 ms per call, so two
    // stamps taken in one statement differ whenever each reads its own clock.
    const slowClock = janitor.name("slow_clock");
    await root.query(
      `CREATE SCHEMA "${slowClock}";
       CREATE FUNCTION "${slowClock}".clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
         AS $$ SELECT pg_catalog.pg_sleep(0.002); SELECT pg_catalog.clock_timestamp() $$;`,
      [],
    );
    const inbox = createSharedInbox({
      conversations: conversationsOn(root, schemas.conversations, () => "staff"),
      store: postgresSharedInboxStore(root, { schema: schemas.inbox }),
      authorize: () => true,
      enqueueReply: async () => {},
    }).forTenant("t");
    const actor = { conversationId: "c1", actorId: "agent" };
    await inbox.open(actor, { type: "case", id: "1" });
    await root.transaction(async (tx) => {
      await tx.query(`SET LOCAL search_path TO "${slowClock}", pg_catalog`, []);
      const scoped = inbox.inTransaction(tx);
      expect(
        (await scoped.execute({ ...actor, type: "receive", key: "r1", body: "Help" })).status,
      ).toBe("applied");
    });
    const ticket = await inbox.get(actor);
    expect(ticket?.waitingSince).not.toBeNull();
    expect(ticket?.waitingSince).toBe(ticket?.lastActivityAt);
  });

  test("the migration checksum is the same whichever schema Conversations lives in", async () => {
    const schemas = {
      conversations: janitor.name("conv_check"),
      inbox: janitor.name("inbox_check"),
    };
    await migrateBoth(root, schemas);
    const elsewhere = sharedInboxMigrations({ conversationsSchema: "conversations_elsewhere" });
    const report = await plan({ executor: root, migrations: elsewhere, schema: schemas.inbox });
    const fresh = await plan({ executor: root, migrations, schema: janitor.name("inbox_none") });

    expect(report).toMatchObject({ version: 2, pending: [] });
    expect(report.applied.map(({ checksum }) => checksum)).toEqual(
      fresh.pending.map(({ checksum }) => checksum),
    );
    await expect(
      migrate({ executor: root, migrations: elsewhere, schema: schemas.inbox }),
    ).resolves.toMatchObject({ applied: [] });
  });

  test("migrations reference a non-default Conversations schema passed to migrate", async () => {
    const schemas = {
      conversations: janitor.name("Conv_Ref"),
      inbox: janitor.name("inbox_ref"),
    };
    await migrate({
      executor: root,
      migrations: conversationsMigrations,
      schema: schemas.conversations,
    });
    await migrate({
      executor: root,
      migrations,
      schema: schemas.inbox,
      references: { CONVERSATIONS_SCHEMA: schemas.conversations },
    });

    const { rows } = await root.query<{ target: string }>(
      `SELECT DISTINCT n.nspname AS target FROM pg_catalog.pg_constraint k
       JOIN pg_catalog.pg_class c ON c.oid = k.confrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_class t ON t.oid = k.conrelid
       JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
       WHERE k.contype = 'f' AND tn.nspname = $1 AND n.nspname <> $1`,
      [schemas.inbox],
    );
    expect(rows).toEqual([{ target: schemas.conversations }]);
    await expect(
      checkSchema({ executor: root, migrations, schema: schemas.inbox }),
    ).resolves.toMatchObject({ version: 2 });
  });

  test("the documented preview upgrade yields a fresh install's schema and backfills wait times", async () => {
    const legacy = janitor.name("inbox_preview");
    const upgraded = {
      conversations: janitor.name("conv_upgraded"),
      inbox: janitor.name("inbox_upgraded"),
    };
    const fresh = { conversations: janitor.name("conv_fresh"), inbox: janitor.name("inbox_fresh") };
    const fixture = (name: string) =>
      readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8");
    await root.transaction(async (tx) => {
      await tx.query(
        `CREATE SCHEMA "${legacy}"; SET LOCAL search_path TO "${legacy}";
        ${fixture("conversations-preview-schema.sql")}
        ${fixture("preview-schema.sql")}
        INSERT INTO makerkit_conversation VALUES ('t','c1','case','1',3),('t','c2','case','2',2),
          ('t','c3','case','3',1);
        INSERT INTO makerkit_conversation_message
          (tenant_id,conversation_id,id,ordinal,request_key,author_id,body,visibility,created_at) VALUES
          ('t','c1','m1',1,'k1','customer','Help','shared','2026-02-01T10:00:00.123456Z'),
          ('t','c1','m2',2,'k2','agent','On it','shared','2026-02-01T11:00:00Z'),
          ('t','c1','m3',3,'k3','customer','Still broken','shared','2026-02-01T12:00:00Z'),
          ('t','c2','m1',1,'k1','customer','Help','shared','2026-03-01T09:00:00Z'),
          ('t','c2','m2',2,'k2','customer','Broken again','shared','2026-03-05T09:00:00Z'),
          ('t','c3','m1',1,'k1','customer','Thanks','shared','2026-03-02T09:00:00Z');
        INSERT INTO makerkit_inbox_ticket (tenant_id,conversation_id,revision,last_activity_at)
          VALUES ('t','c1',3,'2026-02-01T12:00:00.987654Z');
        -- c2 was closed after m1 and reopened by m2; c3 is closed.
        INSERT INTO makerkit_inbox_ticket (tenant_id,conversation_id,state,revision,last_activity_at)
          VALUES ('t','c2','waiting_for_team',3,'2026-03-05T09:00:00Z'),
            ('t','c3','closed',2,'2026-03-03T09:00:00Z');
        INSERT INTO makerkit_inbox_delivery (tenant_id,conversation_id,message_id) VALUES ('t','c1','m2');`,
        [],
      );
    });

    const conversationsUpgrade = readFileSync(
      new URL("../../../conversations/test/fixtures/upgrade.sql", import.meta.url),
      "utf8",
    )
      .replaceAll("public.", `"${legacy}".`)
      // The schema as a string value, then as an identifier.
      .replaceAll("'conversations'", `'${upgraded.conversations}'`)
      .replaceAll(/\bconversations\b/g, `"${upgraded.conversations}"`);
    const inboxUpgrade = upgradeSql
      .replaceAll("public.", `"${legacy}".`)
      .replaceAll(/\bconversations\b/g, `"${upgraded.conversations}"`)
      .replaceAll("'shared_inbox'", `'${upgraded.inbox}'`)
      .replaceAll(/\bshared_inbox\b/g, `"${upgraded.inbox}"`);
    for (let run = 0; run < 2; run++) {
      await root.transaction((tx) => tx.query(conversationsUpgrade, []));
      await root.transaction((tx) => tx.query(inboxUpgrade, []));
    }
    await migrate({
      executor: root,
      migrations: conversationsMigrations,
      schema: upgraded.conversations,
      baseline: 1,
    });
    const baselined = await migrate({
      executor: root,
      migrations: sharedInboxMigrations({ conversationsSchema: upgraded.conversations }),
      schema: upgraded.inbox,
      baseline: 1,
    });
    expect(baselined.baselined.map((entry) => entry.version)).toEqual([1]);
    await migrateBoth(root, fresh);

    const normalized = async (schema: string, conversationsSchema: string) =>
      (await describeSchema(root, schema)).map((entry) =>
        entry.replaceAll(conversationsSchema, "CONVERSATIONS"),
      );
    const expected = await normalized(fresh.inbox, fresh.conversations);
    expect(expected.length).toBeGreaterThan(40);
    expect(await normalized(upgraded.inbox, upgraded.conversations)).toEqual(expected);

    const inbox = createSharedInbox({
      conversations: conversationsOn(root, upgraded.conversations, () => "staff"),
      store: postgresSharedInboxStore(root, { schema: upgraded.inbox }),
      authorize: () => true,
      enqueueReply: async () => {},
    }).forTenant("t");
    const agent = { conversationId: "c1", actorId: "agent" };
    expect(await inbox.get(agent)).toMatchObject({
      revision: 3,
      state: "waiting_for_team",
      lastActivityAt: "2026-02-01T12:00:00.988Z",
      waitingSince: "2026-02-01T12:00:00.000Z",
      firstResponseAt: "2026-02-01T11:00:00.000Z",
    });
    expect(
      (
        await inbox.execute({
          ...agent,
          type: "note",
          key: "after-upgrade",
          expectedRevision: 3,
          body: "Upgraded.",
        })
      ).status,
    ).toBe("applied");
    // The preview recorded no close time, so a reopened ticket's wait starts at its first
    // customer message after the last reply.
    expect(await inbox.get({ ...agent, conversationId: "c2" })).toMatchObject({
      state: "waiting_for_team",
      waitingSince: "2026-03-01T09:00:00.000Z",
      firstResponseAt: null,
    });
    expect(await inbox.get({ ...agent, conversationId: "c3" })).toMatchObject({
      state: "closed",
      waitingSince: null,
    });
    const queue = await inbox.list(agent, { state: "waiting_for_team", order: "oldest" });
    expect(queue?.items.map((ticket) => ticket.conversationId)).toEqual(["c1", "c2"]);
  });

  test("the schema comparison tells column types by typmod and ignores column order", async () => {
    const [precise, coarse, reordered] = ["typmod_a", "typmod_b", "typmod_c"].map((prefix) =>
      janitor.name(prefix),
    );
    await root.query(
      `CREATE SCHEMA "${precise}"; CREATE TABLE "${precise}".t (a text, at timestamptz(3));
       CREATE SCHEMA "${coarse}"; CREATE TABLE "${coarse}".t (a text, at timestamptz);
       CREATE SCHEMA "${reordered}"; CREATE TABLE "${reordered}".t (at timestamptz(3), a text);`,
      [],
    );
    const described = async (schema: string | undefined) =>
      describeSchema(root, schema ?? "missing");
    expect(await described(coarse)).not.toEqual(await described(precise));
    expect(await described(reordered)).toEqual(await described(precise));
  });
});
