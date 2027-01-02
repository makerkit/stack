import { compileDecisionTable, type RuleDefinition } from "@makerkit/rules";
import type { SharedInboxService } from "@makerkit/shared-inbox";
import type { TransactionalSqlExecutor } from "@makerkit/stack-kit/sql";

interface Agent {
  id: string;
  eligible: boolean;
  available: number;
  skills: string[];
}

const definition: RuleDefinition = {
  version: 1,
  fallback: "queue",
  rules: [
    {
      id: "available-specialist",
      name: "Available specialist",
      enabled: true,
      outcome: "assign",
      when: {
        match: "all",
        rules: [
          { field: "eligible", operator: "true", values: [] },
          { field: "available", operator: "gt", values: ["0"] },
          { field: "skills", operator: "all", values: ["billing"] },
        ],
      },
    },
  ],
};

// An app-owned immutable publication. A changed policy must get a new revision.
const published = "billing/v1";
const routing = compileDecisionTable(definition, {
  revision: published,
  outcomes: ["assign", "queue"],
  fields: {
    eligible: { type: "boolean", read: (agent: Agent) => agent.eligible },
    available: { type: "number", read: (agent: Agent) => agent.available },
    skills: { type: "tags", read: (agent: Agent) => agent.skills },
  },
});

/** Route a reviewed billing ticket against live availability. Host tables are in inbox.ts. */
export async function routeInbox(
  db: TransactionalSqlExecutor,
  inbox: SharedInboxService,
  actor: { tenantId: string; actorId: string },
  review: {
    conversationId: string;
    agentId: string;
    ticketRevision: number;
    policyRevision: string;
    key: string;
  },
) {
  const { tenantId, actorId } = actor;
  const { conversationId, ticketRevision, policyRevision, agentId, key } = review;
  return db.transaction(async (tx) => {
    const tickets = inbox.forTenant(tenantId).inTransaction(tx);
    // lockForWrite skips authorization. get and execute perform the host checks.
    const locked = await tickets.lockForWrite(conversationId);
    if (locked.status !== "locked" || !(await tickets.get({ actorId, conversationId })))
      return "unavailable";
    const { ticket } = locked;
    if (ticket.revision !== ticketRevision || policyRevision !== published) return "stale";
    if (
      ticket.state !== "waiting_for_team" ||
      ticket.assigneeId ||
      ticket.automationPaused ||
      ticket.pendingReview
    )
      return "unavailable";
    const { rows } = await tx.query<Agent>(
      `SELECT id, eligible, available, skills FROM routing_agent
       WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,
      [tenantId, agentId],
    );
    const agent = rows[0];
    if (!agent || routing.decide(agent, policyRevision).outcome !== "assign") return "queue";
    const command = await tickets.execute({
      type: "assign",
      actorId,
      conversationId,
      key,
      assigneeId: agentId,
      expectedRevision: ticketRevision,
    });
    if (command.status !== "applied") return command.status;
    const reserved = await tx.query(
      `UPDATE routing_agent SET available=available-1
       WHERE tenant_id=$1 AND id=$2 AND eligible AND available>0 RETURNING id`,
      [tenantId, agentId],
    );
    if (reserved.rows.length !== 1) throw new Error("Capacity reservation failed.");
    return "assigned";
  });
}
