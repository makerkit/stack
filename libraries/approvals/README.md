# Approvals

![MakerKit Approvals · @makerkit/approvals](../../docs/artwork/approvals/approvals-wide.svg)

`@makerkit/approvals` records who can review a versioned subject and what decision they made. Use it for a refund, data access request, vendor exception, or proposed customer reply. A subject can be any tenant-scoped application identifier. Define the decision vocabulary and reviewer policy per workflow type.

## Install and migrate

Install `@makerkit/approvals`, `@makerkit/stack-kit` and your PostgreSQL driver. Approvals keeps its tables in a dedicated schema, `approvals` by default. Apply its migrations with `migrate` from `@makerkit/stack-kit/sql`; a rerun is a no-op.

The examples use these host-supplied values.

<!-- snippet:preamble -->

```ts
import type { Pool } from "pg";

declare const pool: Pool;
declare const tenantId: string, orderId: string, refundVersion: string;
declare const requestId: string, requesterId: string, reviewerId: string, decisionId: string;
declare function canReview(tenantId: string, actorId: string, operation: string): Promise<boolean>;
```

Create the service once, then request an approval and record a decision:

```ts
import { createApprovals, isApprovalsError } from "@makerkit/approvals";
import { migrations, postgresApprovalsStore } from "@makerkit/approvals/postgres";
import { migrate } from "@makerkit/stack-kit/sql";
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);
await migrate({ executor, migrations });

const approvals = createApprovals({
  store: postgresApprovalsStore(executor),
  definitions: {
    refund: { decisions: ["approved", "declined"] },
    dataset_access: { decisions: ["granted", "needs_context"] },
  },
  authorize: ({ actor, operation }) => canReview(actor.tenantId, actor.actorId, operation),
});

const tenant = approvals.forTenant(tenantId);
const { approval } = await tenant.request({
  type: "refund",
  subjectId: orderId,
  subjectVersion: refundVersion,
  key: requestId,
  actorId: requesterId,
  assigneeId: reviewerId,
});

try {
  const result = await tenant.decide({
    type: "refund",
    subjectId: orderId,
    approvalId: approval.id,
    expectedRevision: approval.revision,
    key: decisionId,
    actorId: reviewerId,
    decision: "approved", // "aproved" or a dataset_access decision fails to compile
  });
  if (result.status === "stale") console.log("Reload", result.approval.revision);
} catch (error) {
  if (isApprovalsError(error, "FORBIDDEN")) console.log("Not this reviewer");
  else throw error;
}
```

Pass `definitions` as a literal. `createApprovals` infers the workflow types and their decisions, so `type` only accepts a configured workflow and `decide` only accepts that workflow's decisions. `Approval<D>` is discriminated by `type`, and its `decision` is typed per workflow.

## Authorization and policy

The service calls `authorize` for every operation, inside the operation's transaction, with one object:

| Field       | Value                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `actor`     | `{ tenantId, actorId }`                                                                                |
| `operation` | `"request"`, `"read"`, `"assign"` or `"decide"`                                                        |
| `subject`   | `{ type, subjectId }`                                                                                  |
| `approval`  | The current approval, locked for `assign` and `decide`; `null` for `request`                           |
| `target`    | The intended assignee for `request` and `assign`, the decision for `decide`; `null` when there is none |
| `tx`        | The operation's transaction, for transaction-scoped permission reads                                   |

Return `true` to allow the operation; any other value refuses it. Derive the tenant and actor from trusted context. For requests and assignment changes, verify that the intended assignee is eligible for the subject. For decisions, check the current subject version and reviewer eligibility where the application requires them.

The SDK also enforces its own reviewer policy on `decide`:

- The decision must be one of the workflow's `decisions`.
- The requester cannot decide their own request, unless the workflow sets `allowSelfDecision: true`.
- When the approval has an assignee, only the assignee can decide. An unassigned approval accepts any actor that `authorize` allows.

Following the Stack conventions, reads (`get`, `history`) return `null` and commands (`request`, `assign`, `decide`) throw `NOT_FOUND` when the approval does not exist or `authorize` refuses, so callers cannot tell the two apart.

## Errors

Refusals throw `ApprovalsError`. Test for a code with `isApprovalsError(error, code)`, as the first example does.

| Code                      | When                                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `NOT_FOUND`               | The approval does not exist or `authorize` refused; reads return `null` instead                                 |
| `FORBIDDEN`               | The SDK's reviewer policy refused; `details.reason` is `self_decision` or `not_assignee`                        |
| `KEY_CONFLICT`            | An idempotency key was reused for a different request or mutation                                               |
| `ALREADY_DECIDED`         | The approval already has a decision, so it accepts no further assignment or decision                            |
| `INVALID_INPUT`           | A malformed ID, revision, cursor or limit, or an unknown type or decision; `details: { path, reason }`          |
| `TRANSACTION_REQUIRED`    | `inTransaction` received an executor that is not inside a transaction; pass the transaction callback's executor |
| `INCOMPATIBLE_DEFINITION` | A stored decision is missing from the current workflow definition                                               |
| `UNSUPPORTED_ISOLATION`   | An assignment or decision ran in a transaction that is not READ COMMITTED                                       |

## Idempotency, revisions and history

Keep historical decision values in the workflow definition for as long as the approvals
can be read or replayed. If a stored decision is missing, the service refuses to return
it under an incompatible type. Use a new workflow type when changing the vocabulary,
and keep the old type registered for historical records.

Requests deduplicate by tenant, workflow type, subject, and request key: `request` returns `{ status: "created" | "duplicate", approval }`. Changing the subject version, requester, or initial assignee under the same key is `KEY_CONFLICT`. A new review round uses a new request key. A duplicate `request` returns the approval only if `authorize` also allows the caller to `read` it; a caller with request permission alone receives `NOT_FOUND` on a replay.

Assignments and decisions use their own keys and compare revisions. An approval starts at revision 0, and each applied assignment or decision adds one; pass the revision the actor last saw as `expectedRevision`. They return `{ status: "applied" | "duplicate" | "stale", approval }`; `stale` carries the current approval so the caller can reload and retry. Concurrent decisions commit one result. Assignments and decisions lock the approval and then authorize, so they require READ COMMITTED and throw `UNSUPPORTED_ISOLATION` otherwise.

`history` returns `{ items, nextCursor }`, oldest first, with each event's `action` (`request`, `assign` or `decide`), key, actor, value, revision and `createdAt`. The value is the assignee for a request or assignment and the decision for a decision. Pass `limit` (1–100, default 50), and pass `nextCursor` back as `cursor` for the next page. Each page only includes events through the revision authorized for that read.

Approvals and events expose `createdAt` as ISO 8601 UTC. Pass `clock` to `createApprovals` to stamp them from your own clock; the database clock is the default.

The later examples use the `approvals` service created above and these values.

<!-- snippet:preamble -->

```ts
import type { ApprovalsService } from "@makerkit/approvals";

type Workflows = { refund: { decisions: ["approved", "declined"] } };
declare const approvals: ApprovalsService<Workflows>;
declare const approvalId: string, reviewedRevision: number;
declare const managerId: string, assignmentId: string;
```

Read an approval, reassign it and page through its history:

```ts
const tenant = approvals.forTenant(tenantId);
const subject = { type: "refund", subjectId: orderId } as const;

// Reads return null when the approval is missing or `authorize` refuses.
const approval = await tenant.get({ ...subject, id: approvalId, actorId: managerId });
if (approval) {
  const assigned = await tenant.assign({
    ...subject,
    approvalId: approval.id,
    expectedRevision: approval.revision,
    key: assignmentId,
    actorId: managerId,
    assigneeId: reviewerId, // null clears the assignee
  });
  if (assigned.status === "stale") console.log("Reload", assigned.approval.revision);
}

const read = { ...subject, id: approvalId, actorId: managerId, limit: 20 };
let page = await tenant.history(read);
while (page) {
  for (const event of page.items) {
    console.log(event.revision, event.action, event.actorId, event.value, event.createdAt);
  }
  page = page.nextCursor ? await tenant.history({ ...read, cursor: page.nextCursor }) : null;
}
```

## Transactions and side effects

Each request or transition writes the approval and its history event in one SQL statement.
For a refund or any external effect, enqueue a job in the same transaction as the accepted
decision. Pass the transaction callback's executor to `inTransaction`.

```ts
import { fromPg } from "@makerkit/stack-kit/sql/pg";

const executor = fromPg(pool);

await executor.transaction(async (tx) => {
  const result = await approvals.forTenant(tenantId).inTransaction(tx).decide({
    type: "refund",
    subjectId: orderId,
    approvalId,
    expectedRevision: reviewedRevision, // the revision the reviewer saw
    key: decisionId,
    actorId: reviewerId,
    decision: "approved",
  });
  if (result.status === "applied" && result.approval.decision === "approved") {
    await tx.query("INSERT INTO refund_jobs (order_id) VALUES ($1)", [orderId]);
  }
});
```

Only enqueue on `applied`, or use an idempotent job key, so a replay does not enqueue twice. An error thrown inside the callback rolls back the decision with the rest of the transaction.

Shared Inbox's [`bindReplyApprovals`](../shared-inbox/README.md#recording-reviews-in-approvals) uses this SDK for review and commits the decision and the published reply together.

## Testing

`@makerkit/approvals/testing` runs the real migrations on an in-process PGlite database. Install `@electric-sql/pglite` as a dev dependency.

```ts
import { createTestApprovals } from "@makerkit/approvals/testing";

const { approvals, close } = await createTestApprovals({
  definitions: { refund: { decisions: ["approved", "declined"] } },
});
await approvals.forTenant("tenant_1").request({
  type: "refund",
  subjectId: "order_1",
  subjectVersion: "v1",
  key: "request_1",
  actorId: "requester",
});
await close();
```

It allows every operation unless you pass `authorize`, and it also accepts `clock` and `schema`. The result also carries the `executor`, for transactions that join the service. PGlite is a single session, so prove concurrent decisions on PostgreSQL.

## Development

```sh
pnpm exec vp run --filter @makerkit/approvals build
pnpm --filter @makerkit/approvals test:unit
STACK_TEST_DATABASE_URL=postgres://stack:stack@localhost:5432/stack pnpm --filter @makerkit/approvals test:postgres
```

`test:postgres` runs in uniquely named schemas that it drops afterwards. It skips with a hint when `STACK_TEST_DATABASE_URL` is unset and fails when `CI` is set.
