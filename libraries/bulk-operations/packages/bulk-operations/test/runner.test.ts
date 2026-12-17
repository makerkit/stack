import { expect, it } from "vite-plus/test";
import { executeBatch, isBulkOperationsError, RefuseItem } from "../src/index.ts";
import type { BatchOptions, BatchStore, Run, Settlement } from "../src/index.ts";

function batchFixture() {
  const run: Run = {
    action: "tag",
    version: "1",
    actorId: "operator",
    status: "running",
    done: 3,
    total: 6,
  };
  const candidates = ["4", "5", "6"].map((recordId) => ({ recordId, expectedVersion: null }));
  const settlements: Settlement[] = [];
  const enqueued: number[] = [];
  const store: BatchStore<null> = {
    async claim() {
      return run;
    },
    async pending(limit) {
      return candidates.slice(0, limit);
    },
    savepoint: (work) => work(null),
    async settle(settlement) {
      settlements.push(settlement);
    },
  };
  const options: BatchOptions<null> = {
    store,
    batchSize: 3,
    expectedDone: 3,
    async prepare() {
      return { status: "ready", mutate: async () => "changed" };
    },
    async enqueue(done: number) {
      enqueued.push(done);
    },
  };
  return { options, settlements, enqueued };
}

it("uses an existing checkpoint when a deadline interrupts the batch", async () => {
  const { options, settlements, enqueued } = batchFixture();
  let available = true;
  const batch = await executeBatch({
    ...options,
    canWork: () => available,
    async prepare() {
      return {
        status: "ready",
        async mutate() {
          available = false;
          return "changed";
        },
      };
    },
  });
  expect(batch).toMatchObject({ status: "more", done: 4 });
  expect(settlements[0]?.items.map(({ recordId }) => recordId)).toEqual(["4"]);
  expect(enqueued).toEqual([4]);
});

it("settles an explicit refusal and leaves unexpected failures to the outer transaction", async () => {
  const { options, settlements, enqueued } = batchFixture();
  await expect(
    executeBatch({
      ...options,
      async prepare() {
        return {
          status: "ready",
          async mutate(_, { recordId }) {
            if (recordId === "4") throw new RefuseItem("manual_hold");
            if (recordId === "5") throw new Error("database unavailable");
            return "changed";
          },
        };
      },
    }),
  ).rejects.toThrow("database unavailable");
  expect(settlements).toEqual([]);
  expect(enqueued).toEqual([]);
});

it("rejects a missing checkpoint with INVALID_INPUT", async () => {
  const { options } = batchFixture();
  const error = await executeBatch({
    ...options,
    expectedDone: undefined as unknown as number,
  }).catch((caught: unknown) => caught);
  expect(isBulkOperationsError(error, "INVALID_INPUT")).toBe(true);
  expect((error as { details: unknown }).details).toEqual({
    path: "expectedDone",
    reason: "out_of_range",
  });
});

it("stops the run when the action is refused", async () => {
  const { options, settlements } = batchFixture();
  const result = await executeBatch({
    ...options,
    prepare: async () => ({ status: "stopped", code: "permission_revoked" }),
  });
  expect(result).toEqual({ status: "failed", done: 3, code: "permission_revoked" });
  expect(settlements).toEqual([{ items: [], status: "stopped", code: "permission_revoked" }]);
});
