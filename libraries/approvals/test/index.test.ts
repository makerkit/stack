import { expect, expectTypeOf, test, vi } from "vite-plus/test";
import { createApprovals, isApprovalsError } from "../src/index.ts";
import type { Approval, ApprovalsOptions, ApprovalsStore, StoredApproval } from "../src/index.ts";

const definitions = {
  refund: { decisions: ["approved", "declined"] },
  access: { decisions: ["granted", "needs_context"], allowSelfDecision: true },
} as const;

function mockStore() {
  const tx = {
    executor: { query: vi.fn().mockResolvedValue({ rows: [{ isolation: "read committed" }] }) },
    request: vi.fn(),
    get: vi.fn(),
    event: vi.fn().mockResolvedValue(null),
    update: vi.fn(async (approval: StoredApproval) => ({ ...approval, revision: 1 })),
    history: vi.fn(),
  };
  const store: ApprovalsStore = { transaction: (work) => work(tx), inTransaction: () => tx };
  return { store, tx };
}

function service(
  store: ApprovalsStore,
  authorize: ApprovalsOptions<typeof definitions>["authorize"] = () => true,
) {
  return createApprovals({ store, definitions, authorize }).forTenant("tenant");
}

const approval: StoredApproval = {
  tenantId: "tenant",
  type: "refund",
  subjectId: "order",
  id: "approval",
  subjectVersion: "1",
  requestedBy: "requester",
  assigneeId: "reviewer",
  decision: null,
  decidedBy: null,
  revision: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
};

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

test("unknown workflow types are refused as INVALID_INPUT before calling the host", async () => {
  const authorize = vi.fn();
  const { store } = mockStore();
  const approvals = createApprovals({
    store,
    authorize,
    definitions: { refund: { decisions: ["approved", "declined"] } },
  }).forTenant("tenant");
  const unconfigured = "unconfigured" as "refund";
  const error = await rejection(
    approvals.request({
      key: "request-1",
      type: unconfigured,
      subjectId: "subject-1",
      subjectVersion: "1",
      actorId: "requester",
    }),
  );
  expect(isApprovalsError(error, "INVALID_INPUT")).toBe(true);
  expect(error).toMatchObject({ details: { path: "type", reason: "unknown_type" } });
  expect(authorize).not.toHaveBeenCalled();
});

test("authorize receives one object and the store records what the policy reviewed", async () => {
  const command = {
    type: "refund" as const,
    subjectId: "order",
    approvalId: approval.id,
    actorId: "reviewer",
    key: "decision",
    expectedRevision: 0,
    decision: "approved" as const,
  };
  const { store, tx } = mockStore();
  tx.get.mockResolvedValue(approval);
  const approvals = service(store, (request) => {
    expect(request).toMatchObject({
      actor: { tenantId: "tenant", actorId: "reviewer" },
      operation: "decide",
      subject: { type: "refund", subjectId: "order" },
      approval: { id: "approval" },
      target: "approved",
    });
    command.actorId = "another-actor";
    command.key = "other-key";
    return true;
  });

  const result = await approvals.decide(command);
  expect(result.status).toBe("applied");
  expect(tx.update).toHaveBeenCalledWith(
    approval,
    expect.objectContaining({ actorId: "reviewer", key: "decision" }),
  );
});

test("validation throws ApprovalsError INVALID_INPUT, never TypeError or RangeError", async () => {
  const { store } = mockStore();
  const approvals = service(store);
  const read = { type: "refund" as const, subjectId: "order", id: "a", actorId: "viewer" };
  const cases: [Promise<unknown>, string][] = [
    [approvals.assign(null as never), "input"],
    [approvals.decide(null as never), "input"],
    [approvals.get({ ...read, actorId: "" }), "actorId"],
    [approvals.history({ ...read, limit: 101 }), "limit"],
    [approvals.history({ ...read, cursor: "%%%" }), "cursor"],
    [
      approvals.assign({
        ...read,
        approvalId: "a",
        key: "k",
        expectedRevision: -1,
        assigneeId: null,
      }),
      "expectedRevision",
    ],
  ];
  for (const [promise, path] of cases) {
    const error = await rejection(promise);
    expect(isApprovalsError(error, "INVALID_INPUT")).toBe(true);
    expect(error).toMatchObject({ details: { path } });
  }
});

test("a lost compare-and-set returns stale with the current approval", async () => {
  const { store, tx } = mockStore();
  tx.get.mockResolvedValue({ ...approval, revision: 2 });
  const result = await service(store).assign({
    type: "refund",
    subjectId: "order",
    approvalId: approval.id,
    actorId: "manager",
    key: "assign",
    expectedRevision: 1,
    assigneeId: "reviewer",
  });
  expect(result).toMatchObject({ status: "stale", approval: { revision: 2 } });
});

test("types and decisions come from the definitions (plan 4.2)", () => {
  const { store } = mockStore();
  const approvals = service(store);
  const transition = {
    subjectId: "order",
    approvalId: "approval",
    actorId: "reviewer",
    key: "k",
    expectedRevision: 0,
  };
  const compileOnly = (): void => {
    void approvals.decide({ ...transition, type: "refund", decision: "approved" });
    void approvals.decide({ ...transition, type: "access", decision: "needs_context" });
    // @ts-expect-error -- misspelled decision
    void approvals.decide({ ...transition, type: "refund", decision: "aproved" });
    // @ts-expect-error -- a decision of another workflow
    void approvals.decide({ ...transition, type: "refund", decision: "granted" });
    void approvals.request({
      // @ts-expect-error -- misspelled workflow type
      type: "refnud",
      subjectId: "order",
      subjectVersion: "1",
      key: "k",
      actorId: "a",
    });
  };
  expect(typeof compileOnly).toBe("function");

  type Decided = Awaited<ReturnType<typeof approvals.decide<"refund">>>["approval"];
  expectTypeOf<Decided["decision"]>().toEqualTypeOf<"approved" | "declined" | null>();
  expectTypeOf<Approval<typeof definitions>["type"]>().toEqualTypeOf<"refund" | "access">();
  expectTypeOf<Approval["createdAt"]>().toEqualTypeOf<string>();
});
