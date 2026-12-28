import type { AcceptancePolicy } from "@makerkit/forms";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { WorkflowsClient, Action } from "@makerkit/workflows";
import { fail } from "@makerkit/workflows-core";
import type { createNotifications } from "@makerkit/notifications";

export function onFinalization(
  workflows: (tenantId: string) => WorkflowsClient,
): AcceptancePolicy<SqlExecutor> {
  return {
    id: "intake",
    version: 1,
    async accept({ tenantId, submission, tx }) {
      const { company, budget } = submission.answers;
      if (typeof company !== "string" || typeof budget !== "number") fail("INVALID_INPUT");
      const sourceId = submission.ref.id;
      const runs = await workflows(tenantId).inTransaction(tx).accept({
        type: "submitted",
        version: 1,
        key: sourceId,
        sourceId,
        eventTime: new Date().toISOString(),
        input: { company, budget },
      });
      if (!runs.length) fail("CONFLICT");
    },
  };
}

type Host = {
  notifications: ReturnType<typeof createNotifications>;
  eligibleRecipient: (tx: SqlExecutor, tenantId: string, runId: string) => Promise<string>;
};
export const alertOwner: Action<Host> = {
  type: "notify-owner",
  version: 1,
  kind: "notification",
  capability: "crm.notify",
  transactional: true,
  async execute({ actor, context, tx, runId, executionKey }) {
    if (!tx) fail("INVALID_INPUT");
    const recipientId = await context.eligibleRecipient(tx, actor.tenantId, runId);
    await context.notifications
      .forTenant(actor.tenantId)
      .inTransaction(tx)
      .publish({
        key: executionKey,
        recipientId,
        topic: "intake",
        title: "New enquiry",
        body: "Open the sales queue.",
        defaults: { inbox: true, email: false },
      });
    return {};
  },
  simulate: () => ({}),
};
