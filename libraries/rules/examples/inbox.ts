import { createTestSharedInbox } from "@makerkit/shared-inbox/testing";
import { routeInbox } from "./route-inbox.ts";

export async function inboxExample() {
  const harness = await createTestSharedInbox({
    async authorize(request) {
      const { actor, tx } = request;
      const { rows } = await tx.query<{ can_assign: boolean }>(
        "SELECT can_assign FROM routing_staff WHERE tenant_id=$1 AND id=$2 FOR SHARE",
        [actor.tenantId, actor.actorId],
      );
      return request.operation === "assign" ? rows[0]?.can_assign === true : rows.length === 1;
    },
  });
  const { executor, inbox } = harness;
  try {
    await executor.query(
      `
      CREATE TABLE routing_agent (tenant_id text, id text, eligible boolean NOT NULL,
        available integer NOT NULL CHECK (available>=0), skills text[] NOT NULL, PRIMARY KEY(tenant_id,id));
      CREATE TABLE routing_staff (tenant_id text, id text, can_assign boolean NOT NULL, PRIMARY KEY(tenant_id,id));
      INSERT INTO routing_agent VALUES ('north','maya',true,1,'{billing}'),('south','maya',true,3,'{billing}'),
        ('north','sam',false,2,'{billing}'),('north','alex',true,1,'{product}');
      INSERT INTO routing_staff VALUES ('north','lead',true);`,
      [],
    );
    const tickets = inbox.forTenant("north");
    const actor = { tenantId: "north", actorId: "lead" };
    for (const conversationId of ["one", "two"]) {
      await tickets.open(
        { conversationId, actorId: actor.actorId },
        { type: "billing", id: conversationId },
      );
    }
    const review = {
      conversationId: "one",
      ticketRevision: 0,
      agentId: "maya",
      policyRevision: "billing/v1",
      key: "assignment/1",
    };
    const route = (patch: Partial<typeof review>) =>
      routeInbox(executor, inbox, actor, { ...review, ...patch });
    return { harness, route, tickets };
  } catch (error) {
    await harness.close();
    throw error;
  }
}

if (import.meta.main) {
  const example = await inboxExample();
  try {
    console.log("Case one", await example.route({}));
    console.log("Case two", await example.route({ conversationId: "two", key: "assignment/2" }));
  } finally {
    await example.harness.close();
  }
}
