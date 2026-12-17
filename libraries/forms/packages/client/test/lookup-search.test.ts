import { expect, it, vi } from "vite-plus/test";
import { createFormSession, createLookupSearch } from "../src/index.ts";
import type { LookupSearchLoader, LookupSearchPage } from "../src/index.ts";

const source = { id: "catalog", version: 1 };

it("returns only the latest results even if the previous loader ignores abort", async () => {
  let settleOld!: (page: LookupSearchPage) => void;
  const oldPage = new Promise<LookupSearchPage>((resolve) => {
    settleOld = resolve;
  });
  const page = { options: [{ id: "new", label: "New" }], nextCursor: "more" };
  const load = vi.fn<LookupSearchLoader>().mockReturnValueOnce(oldPage).mockResolvedValueOnce(page);
  const picker = createLookupSearch(load);

  const old = picker.search({ source, query: "o" });
  const latest = picker.search({ source, query: "new", cursor: "next" });
  await expect(old).resolves.toEqual({ kind: "obsolete" });
  await expect(latest).resolves.toEqual({ kind: "ready", page });
  expect(load.mock.calls[0]?.[0].signal.aborted).toBe(true);
  expect(load.mock.calls[1]?.[0]).toMatchObject({ source, query: "new", cursor: "next" });
  settleOld({ options: [{ id: "old", label: "Old" }] });
});

it("can cancel a stalled loader and reports malformed or failed results", async () => {
  const malformed: unknown = { options: [{}] };
  const load = vi
    .fn<LookupSearchLoader>()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValueOnce(malformed as LookupSearchPage)
    .mockRejectedValueOnce(new Error("Disconnected"));
  const picker = createLookupSearch(load);

  const active = picker.search({ source, query: "vendor" });
  picker.cancel();
  await expect(active).resolves.toEqual({ kind: "obsolete" });
  await expect(picker.search({ source, query: "vendor" })).resolves.toEqual({
    kind: "unavailable",
  });
  await expect(picker.search({ source, query: "vendor" })).resolves.toEqual({
    kind: "unavailable",
  });
});

it.each(["customer-123 ", "x".repeat(129), "a\0b"])(
  "rejects a catalog option whose ID cannot be submitted",
  async (id) => {
    const picker = createLookupSearch(async () => ({ options: [{ id, label: "Customer" }] }));
    await expect(picker.search({ source, query: "customer" })).resolves.toEqual({
      kind: "unavailable",
    });
  },
);

it("discards a late page after a parent edit even when the same query is reused", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const session = createFormSession({
    initial: { form: { id: "test", revisionId: "rev" } },
    transport: {
      submit: () => {
        throw new Error("Unexpected write");
      },
      lookup: async () => {
        await pending;
        return { kind: "ok", value: { options: [] } };
      },
    },
  });
  const request = { path: ["city"], query: "" };
  session.setAnswer("country", "us");
  const old = session.searchLookup(request);
  session.setAnswer("country", "tw");
  finish();
  expect(await old).toEqual({ kind: "obsolete" });
  expect(await session.searchLookup(request)).toMatchObject({ kind: "ok" });
});
