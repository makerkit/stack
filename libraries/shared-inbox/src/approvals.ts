import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import type { Draft, ReplyApprovals } from "./index.ts";

/** Where a draft's review lives in Approvals. The host persists it per draft. */
export type ApprovalLink = { subjectId: string; approvalId: string };

export type ReplyApprovalsOptions = {
  /** The Approvals workflow type registered for inbox replies. */
  type: string;
  /** Names the requester and a stable subject ID for a draft. */
  prepare(
    tx: SqlExecutor,
    draft: Draft,
  ): Promise<{ subjectId: string; actorId: string; assigneeId?: string }>;
  getLink(tx: SqlExecutor, draft: Draft): Promise<ApprovalLink | null>;
  saveLink(tx: SqlExecutor, draft: Draft, link: ApprovalLink): Promise<void>;
  /**
   * The host's Approvals client for the tenant, bound to `tx`. `decide` must throw unless
   * the decision was recorded, so a refusal rolls back the whole inbox command.
   */
  forTenant(
    tenantId: string,
    tx: SqlExecutor,
  ): {
    request(input: {
      type: string;
      subjectId: string;
      subjectVersion: string;
      actorId: string;
      assigneeId?: string;
    }): Promise<{ id: string }>;
    decide(input: {
      type: string;
      subjectId: string;
      approvalId: string;
      actorId: string;
      decision: "approved" | "rejected";
    }): Promise<void>;
  };
};

/** Bridges the host's Approvals service into draft review, in the inbox's transaction. */
export function bindReplyApprovals(options: ReplyApprovalsOptions): ReplyApprovals {
  async function requestApproval(tx: SqlExecutor, draft: Draft): Promise<ApprovalLink> {
    const input = await options.prepare(tx, draft);
    const approval = await options.forTenant(draft.tenantId, tx).request({
      type: options.type,
      ...input,
      subjectVersion: String(draft.conversationRevision),
    });
    const link = { subjectId: input.subjectId, approvalId: approval.id };
    await options.saveLink(tx, draft, link);
    return link;
  }

  return {
    async request({ tx, draft }) {
      await requestApproval(tx, draft);
    },
    async decide({ tx, draft, actorId, decision }) {
      // A draft created before the bridge was enabled has no link yet.
      const link = (await options.getLink(tx, draft)) ?? (await requestApproval(tx, draft));
      await options
        .forTenant(draft.tenantId, tx)
        .decide({ type: options.type, ...link, actorId, decision });
    },
  };
}
