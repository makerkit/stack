import { fakeClock } from "@makerkit/stack-kit/testing";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { isApprovalsError } from "../src/index.ts";
import { createTestApprovals } from "../src/testing.ts";
import type { TestApprovals } from "../src/testing.ts";

const definitions = { refund: { decisions: ["approved", "declined"] } } as const;
const clock = fakeClock("2026-05-04T08:00:00.000Z");
let harness: TestApprovals<typeof definitions>;
beforeAll(async () => {
  harness = await createTestApprovals({ definitions, clock });
});
afterAll(() => harness.close());

test("approvals and history events round-trip createdAt (plan 1.8)", async () => {
  const approvals = harness.approvals.forTenant("acme");
  const ref = { type: "refund", subjectId: "order-1" } as const;
  const requested = await approvals.request({
    ...ref,
    key: "request",
    actorId: "requester",
    subjectVersion: "v1",
    assigneeId: "reviewer",
  });
  expect(requested.status).toBe("created");
  expect(requested.approval.createdAt).toBe("2026-05-04T08:00:00.000Z");

  clock.advance(60_000);
  const decided = await approvals.decide({
    ...ref,
    approvalId: requested.approval.id,
    actorId: "reviewer",
    key: "decision",
    expectedRevision: 0,
    decision: "approved",
  });
  expect(decided).toMatchObject({ status: "applied", approval: { decision: "approved" } });
  expect(decided.approval.createdAt).toBe("2026-05-04T08:00:00.000Z");

  const fetched = await approvals.get({ ...ref, id: requested.approval.id, actorId: "viewer" });
  expect(fetched).toEqual(decided.approval);
  const history = await approvals.history({ ...ref, id: requested.approval.id, actorId: "viewer" });
  expect(history?.items.map((event) => [event.action, event.createdAt])).toEqual([
    ["request", "2026-05-04T08:00:00.000Z"],
    ["decide", "2026-05-04T08:01:00.000Z"],
  ]);

  const replay = await approvals.decide({
    ...ref,
    approvalId: requested.approval.id,
    actorId: "reviewer",
    key: "decision",
    expectedRevision: 0,
    decision: "approved",
  });
  expect(replay.status).toBe("duplicate");
  const late = approvals.assign({
    ...ref,
    approvalId: requested.approval.id,
    actorId: "manager",
    key: "late",
    expectedRevision: 1,
    assigneeId: null,
  });
  await expect(late).rejects.toSatisfy((error) => isApprovalsError(error, "ALREADY_DECIDED"));
});
