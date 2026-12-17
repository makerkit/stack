import { describe, expect, it, vi } from "vite-plus/test";
import type { SqlExecutor } from "@makerkit/stack-kit/sql";
import { createResourceReads } from "../src/internal/reads/resources.ts";

function recorder(ids: string[] = []) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const executor: SqlExecutor = {
    async query<R>(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      return {
        rows: ids.map((id) => ({
          id,
          tenant_id: "a",
          version: 1,
          kind: "person",
          name: "Host",
          default_schedule_id: null,
          metadata: {},
          archived_at: null,
          created_at: "0",
          updated_at: "0",
        })) as R[],
      };
    },
  };
  return { reads: createResourceReads(executor, "CustomBooking"), calls };
}

describe("resource reader compiled queries (ADR-0016, R5)", () => {
  it.each(["40001", "40P01"])(
    "preserves retryable %s on a joined read without retrying it",
    async (code) => {
      const query = vi.fn().mockRejectedValue(Object.assign(new Error("private SQL"), { code }));
      const root = { query: vi.fn() };
      const reads = createResourceReads(root);
      const error = await reads
        .get({ tenantId: "a", id: "r" }, { transaction: { query } })
        .catch((error: unknown) => error);
      expect(error).toMatchObject({ code: "CONCURRENCY_RETRY_EXHAUSTED", retryable: true });
      expect(JSON.stringify(error)).not.toMatch(/private|40001|40P01/);
      expect(query).toHaveBeenCalledOnce();
      expect(root.query).not.toHaveBeenCalled();
    },
  );
  it("constructs without I/O and binds get tenant and ID with exact timestamp projections", async () => {
    const { reads, calls } = recorder();
    expect(calls).toEqual([]);
    await expect(reads.get({ tenantId: "a", id: "r" })).resolves.toBeNull();
    expect(calls[0]?.params).toEqual(["a", "r"]);
    expect(calls[0]?.sql).toContain('from "CustomBooking"."resources"');
    expect(calls[0]?.sql).toContain('"tenant_id" = $1');
    expect(calls[0]?.sql).toContain('(extract(epoch from "created_at") * 1000)::text');
    expect(calls[0]?.sql).not.toContain("select *");
    await expect(recorder(["r"]).reads.get({ tenantId: "a", id: "r" })).resolves.toMatchObject({
      id: "r",
    });
  });
  it("filters kind, trims lookahead, and binds cursor context before SQL", async () => {
    const { reads, calls } = recorder(["a", "b", "c"]);
    const first = await reads.list({ tenantId: "a", kind: "person", limit: 2 });
    expect(first.items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(calls[0]?.params).toEqual(["a", "person", 3]);
    expect(calls[0]?.sql).toContain('"kind" = $2');
    await reads.list({ tenantId: "a", kind: "person", limit: 2, cursor: first.nextCursor! });
    expect(calls[1]?.params).toEqual(["a", "person", "b", 3]);
    expect(calls[1]?.sql).toContain('"id" collate "C" > $3::text collate "C"');
    for (const input of [
      { tenantId: "b", kind: "person" },
      { tenantId: "a", kind: "room" },
      { tenantId: "a" },
    ]) {
      await expect(
        reads.list({ ...input, limit: 2, cursor: first.nextCursor! }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    await expect(reads.list({ tenantId: "a", limit: 0 })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(calls).toHaveLength(2);
  });
  it("handles empty and final unfiltered pages", async () => {
    await expect(recorder().reads.list({ tenantId: "a", limit: 1 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    const { reads, calls } = recorder(["a"]);
    expect((await reads.list({ tenantId: "a", limit: 1 })).nextCursor).toBeNull();
    expect(calls[0]?.params).toEqual(["a", 2]);
  });
});
