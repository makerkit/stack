import { expect, test, vi } from "vite-plus/test";
import {
  advanceBatchMigration,
  isImportsError,
  openMigrationDraft,
  reconcileMigration,
  reconciles,
  resumeBatchMigration,
  stopBatchMigration,
  type MigrationLedger,
  type MigrationReceiptGroup,
  type MigrationRunStatus,
} from "../src/migration.ts";

const group: MigrationReceiptGroup = {
  step: "sites",
  status: "applied",
  attempts: 1,
  chunks: 1,
  source: 2,
  created: 2,
  updated: 0,
  unchanged: 0,
  failed: 0,
  unresolved: 0,
};

function invalidPath(work: () => unknown) {
  try {
    work();
  } catch (error) {
    if (isImportsError(error, "INVALID_INPUT")) return error.details;
    throw error;
  }
  throw new Error("expected INVALID_INPUT");
}

test("requires a unique declared step for each receipt group", () => {
  expect(invalidPath(() => reconcileMigration({ steps: [], groups: [group] }))).toEqual({
    path: "groups[0].step",
    reason: "unknown_step",
  });
  expect(
    invalidPath(() =>
      reconcileMigration({ steps: [{ step: "sites" }, { step: "sites" }], groups: [group] }),
    ),
  ).toEqual({ path: "steps[1].step", reason: "duplicate" });
});

test("checks each applied group before adding its counts to the step", () => {
  const receipt = reconcileMigration({
    steps: [{ step: "sites" }],
    groups: [
      { ...group, created: 1 },
      { ...group, attempts: 2, created: 3 },
    ],
  });
  expect(receipt.totals).toMatchObject({ source: 4, created: 4 });
  expect(receipt.steps[0]?.reconciles).toBe(false);
  expect(receipt.reconciles).toBe(false);
});

test("rejects invalid receipt counters even when they cancel", () => {
  expect(reconciles({ ...group, pending: 0, created: 3, failed: -1 })).toBe(false);
  expect(
    invalidPath(() =>
      reconcileMigration({ steps: [{ step: "sites" }], groups: [{ ...group, attempts: 1.5 }] }),
    ),
  ).toEqual({ path: "groups[0].attempts", reason: "not_count" });
});

const now = new Date("2026-01-01");
type Run = { id: string; status: MigrationRunStatus; step: number; updatedAt: Date | string };
function ledger(status: MigrationRunStatus, found = true) {
  const run: Run = { id: "run", status, step: 0, updatedAt: now };
  return {
    lockRun: vi.fn(async () => (found ? run : null)),
    updateRun: vi.fn(async () => {}),
    nextBatch: vi.fn<MigrationLedger<Run, string, string>["nextBatch"]>(),
    readAttempt: vi.fn<MigrationLedger<Run, string, string>["readAttempt"]>(),
    updateBatch: vi.fn(async () => {}),
    touch: vi.fn(async () => {}),
    measure: vi.fn(async () => ({ total: 1, rows: 2, revision: "current" })),
    resetUnsuccessfulAttempts: vi.fn(async () => {}),
  } satisfies MigrationLedger<Run, string, string>;
}

test("requires a matching draft revision even when the chunk count is unchanged", async () => {
  const db = ledger("draft");
  const args = { ledger: db, now, stallMs: 1, actingBy: "operator" };
  expect(
    await resumeBatchMigration({ ...args, previewed: { total: 1, revision: "previous" } }),
  ).toEqual({ status: "changed" });
  expect(db.resetUnsuccessfulAttempts).not.toHaveBeenCalled();
  expect(db.updateRun).not.toHaveBeenCalled();
  expect(
    await resumeBatchMigration({ ...args, previewed: { total: 1, revision: "current" } }),
  ).toEqual({ status: "started", step: 1, from: "draft", rows: 2 });
  expect(db.updateRun).toHaveBeenCalledWith({
    status: "running",
    step: 1,
    actingBy: "operator",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
});

test.each(["staged", "pending"] as const)(
  "rejects impossible %s outcomes before persisting a receipt",
  async (status) => {
    const db = ledger("running");
    const batch = { id: "batch", step: "sites", attempts: 1, unresolved: 2 };
    db.nextBatch
      .mockResolvedValueOnce(
        status === "staged"
          ? { ...batch, status, importRunId: "attempt" }
          : { ...batch, status, importRunId: null },
      )
      .mockResolvedValue(null);
    db.readAttempt.mockResolvedValue({
      status: "done",
      created: 3,
      updated: 0,
      unchanged: 0,
      failed: 0,
      error: null,
      failures: [],
    });
    await expect(
      advanceBatchMigration({
        ledger: db,
        expected: 0,
        now,
        unavailable: "unavailable",
        missingAttempt: "missing",
        definition: () => ({}),
        prepare: async () => ({ kind: "empty", failed: 0, unresolved: 2 }),
      }),
    ).rejects.toMatchObject({
      code: "INVALID_INPUT",
      details: { path: "unresolved", reason: "exceeds_failed" },
    });
    expect(db.updateBatch).not.toHaveBeenCalled();
    expect(db.updateRun).not.toHaveBeenCalled();
  },
);

test("an advance on another step is idle and a finished ledger ends as done", async () => {
  const db = ledger("running");
  db.nextBatch.mockResolvedValue(null);
  const input = {
    ledger: db,
    now: "2026-01-02T00:00:00Z",
    unavailable: "unavailable",
    missingAttempt: "missing",
    definition: () => ({}),
    prepare: async () => ({ kind: "empty", failed: 0, unresolved: 0 }) as const,
  };
  expect(await advanceBatchMigration({ ...input, expected: 7 })).toEqual({ status: "idle" });
  expect(await advanceBatchMigration({ ...input, expected: 0 })).toMatchObject({
    status: "ended",
    outcome: "done",
    error: null,
  });
  expect(db.updateRun).toHaveBeenCalledWith({
    status: "done",
    finishedAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  });
});

test("retains pending, unresolved and replay counts across distinct declared steps", () => {
  const result = reconcileMigration({
    steps: [{ step: "sites" }, { step: "teams" }, { step: "devices" }],
    groups: [
      { ...group, source: 3, created: 1, failed: 1, unresolved: 1 },
      { ...group, step: "teams", status: "staged", created: 0, attempts: 2 },
    ],
  });
  expect(result.totals).toMatchObject({
    source: 5,
    created: 1,
    failed: 1,
    unresolved: 1,
    pending: 2,
    replayed: 2,
  });
  expect(result.reconciles).toBe(true);
});

test("resumes a previously started run without a new preview", async () => {
  const db = ledger("stopped");
  expect(
    await resumeBatchMigration({
      ledger: db,
      now,
      stallMs: 1,
      actingBy: "operator",
      previewed: null,
    }),
  ).toMatchObject({ status: "started", from: "stopped" });
});

test("a missing ledger run throws MIGRATION_RUN_NOT_FOUND instead of returning a code", async () => {
  const db = ledger("running", false);
  const notFound = { code: "MIGRATION_RUN_NOT_FOUND" };
  await expect(
    resumeBatchMigration({ ledger: db, now, stallMs: 1, actingBy: "a", previewed: null }),
  ).rejects.toMatchObject(notFound);
  await expect(stopBatchMigration({ ledger: db, now })).rejects.toMatchObject(notFound);
  await expect(
    openMigrationDraft({
      runId: "missing",
      lockDraft: async () => null,
      createDraft: async () => "new",
      touch: async () => {},
    }),
  ).rejects.toMatchObject(notFound);
});

test("an invalid time is INVALID_INPUT", async () => {
  await expect(
    stopBatchMigration({ ledger: ledger("running"), now: "soon" }),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    details: { path: "now", reason: "invalid_date" },
  });
});
