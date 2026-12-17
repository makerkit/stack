import type { SubmitRequest } from "@makerkit/forms";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { createFormSession, startFormAutosave } from "../src/index.ts";
import type { SubmitResult } from "../src/index.ts";

const form = { id: "form", revisionId: "revision" };
const delayMs = 100;

function committed(version: number, replayed = false): SubmitResult {
  return {
    kind: "committed",
    receipt: { submission: { id: "draft", version }, status: "draft", replayed },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("debounces edits and saves changes still pending after a slow write", async () => {
  let commitFirst!: (result: SubmitResult) => void;
  const firstSave = new Promise<SubmitResult>((resolve) => {
    commitFirst = resolve;
  });
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockReturnValueOnce(firstSave)
    .mockResolvedValueOnce(committed(2));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  const onResult = vi.fn();
  const autosave = startFormAutosave(session, { delayMs, onResult });

  session.setAnswer("name", "A");
  await vi.advanceTimersByTimeAsync(50);
  session.setAnswer("name", "Alex");
  await vi.advanceTimersByTimeAsync(99);
  expect(submit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[0]).toMatchObject({ intent: "save", answers: { name: "Alex" } });

  session.setAnswer("name", "Alexander");
  await vi.advanceTimersByTimeAsync(200);
  expect(submit).toHaveBeenCalledTimes(1);
  commitFirst(committed(1));
  await vi.advanceTimersByTimeAsync(100);

  expect(submit.mock.calls[1]?.[0]).toMatchObject({
    submission: { id: "draft", version: 1 },
    changes: { set: { name: "Alexander" } },
  });
  expect(onResult.mock.calls).toEqual([[committed(1)], [committed(2)]]);
  expect(session.getSnapshot().dirty).toBe(false);
  autosave.stop();
});

it("waits for an edit after a rejected draft, even when preview refreshes state", async () => {
  const rejection = { kind: "rejected", problem: { code: "INVALID_ANSWERS" } } as const;
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockResolvedValueOnce(rejection)
    .mockResolvedValueOnce(committed(1));
  const preview = vi.fn().mockResolvedValue(rejection);
  const session = createFormSession({ initial: { form }, transport: { submit, preview } });
  const autosave = startFormAutosave(session, { delayMs });

  session.setAnswer("email", "invalid");
  await vi.advanceTimersByTimeAsync(delayMs);
  await session.preview();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(submit).toHaveBeenCalledTimes(1);

  session.setAnswer("email", "alex@example.test");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(session.getSnapshot().dirty).toBe(false);
  autosave.stop();
});

it("leaves recovery of an uncertain request to the session and resumes after retry", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValueOnce(committed(1, true))
    .mockResolvedValueOnce(committed(2));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  const autosave = startFormAutosave(session, { delayMs });

  session.setAnswer("name", "Alex");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(session.getSnapshot().status).toBe("uncertain");
  session.setAnswer("name", "Alexander");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(submit).toHaveBeenCalledTimes(1);
  await expect(autosave.flush()).resolves.toBeNull();

  await expect(session.retry()).resolves.toEqual(committed(1, true));
  expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit).toHaveBeenCalledTimes(3);
  expect(session.getSnapshot().dirty).toBe(false);
  autosave.stop();
});

it("suspends saves during conflicts and resumes after an authorized rebase", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "STALE_REVISION" } })
    .mockResolvedValueOnce(committed(3));
  const draft = { form, status: "draft", ref: { id: "draft", version: 1 }, answers: {} } as const;
  const session = createFormSession({ initial: { submission: draft }, transport: { submit } });
  const autosave = startFormAutosave(session, { delayMs });

  session.setAnswer("name", "Alex");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(session.getSnapshot().status).toBe("conflict");
  session.setAnswer("name", "Alexander");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit).toHaveBeenCalledTimes(1);

  expect(
    session.rebase({
      ...draft,
      ref: { ...draft.ref, version: 2 },
      answers: { email: "alex@example.test" },
    }),
  ).toEqual({ kind: "rebased" });
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit.mock.calls[1]?.[0]).toMatchObject({
    submission: { id: "draft", version: 2 },
    changes: { set: { name: "Alexander" } },
  });
  autosave.stop();
});

it("flushes immediately and stops scheduled writes when disposed", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockResolvedValueOnce(committed(1));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  const onResult = vi.fn();
  const autosave = startFormAutosave(session, { delayMs, onResult });

  session.setAnswer("name", "Alex");
  const first = autosave.flush();
  expect(autosave.flush()).toBe(first);
  await expect(first).resolves.toEqual(committed(1));
  expect(onResult).not.toHaveBeenCalled();

  session.setAnswer("name", "Alexander");
  await vi.advanceTimersByTimeAsync(50);
  autosave.stop();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(autosave.flush()).resolves.toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
});

it("resumes after a retry refused before Forms saw it commits", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "UNAUTHENTICATED" } })
    .mockResolvedValueOnce(committed(1, true))
    .mockResolvedValueOnce(committed(2));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  const autosave = startFormAutosave(session, { delayMs });

  session.setAnswer("name", "A");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(session.getSnapshot().status).toBe("uncertain");
  session.setAnswer("name", "Alex");
  await expect(session.retry()).resolves.toEqual({ kind: "uncertain" });
  expect(session.getSnapshot().problem).toEqual({ code: "UNAUTHENTICATED" });

  await expect(session.retry()).resolves.toEqual(committed(1, true));
  expect(session.getSnapshot()).toMatchObject({ status: "editing", problem: null, dirty: true });
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit).toHaveBeenCalledTimes(4);
  expect(submit.mock.calls[3]?.[0]).toMatchObject({ changes: { set: { name: "Alex" } } });
  expect(session.getSnapshot().dirty).toBe(false);
  autosave.stop();
});

it("stays paused after abandon() until the app reconciles the write", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue(committed(2));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  const autosave = startFormAutosave(session, { delayMs });

  session.setAnswer("name", "Ada");
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(session.getSnapshot().status).toBe("uncertain");
  expect(session.abandon()).not.toBeNull();
  // The abandoned write may have committed; a save with a new key could duplicate it, so
  // edits made during the receipt lookup wait too.
  session.setAnswer("name", "Ada Lovelace");
  await vi.advanceTimersByTimeAsync(delayMs * 5);
  expect(await autosave.flush()).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(session.getSnapshot()).toMatchObject({ status: "reconciling", dirty: true });

  // The lookup found the committed draft.
  expect(session.reconcile(receipt(1))).toEqual({
    kind: "reconciled",
  });
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]?.[0]).toMatchObject({
    submission: { id: "draft", version: 1 },
    changes: { set: { name: "Ada Lovelace" } },
  });
  autosave.stop();
});

function receipt(version: number) {
  return { submission: { id: "draft", version }, status: "draft", replayed: true } as const;
}

it("pauses automatic attempts on storage failure until an edit or manual flush", async () => {
  let quotaFull = true;
  const session = createFormSession({
    initial: { form },
    publication: {
      ref: form,
      definition: { formatVersion: 1, fields: [{ id: "name", type: "text", label: "Name" }] },
    },
    draftMode: "partial",
    transport: { submit: async () => committed(1) },
    recovery: {
      key: "attempt",
      ttlMs: 60000,
      storage: {
        getItem: () => null,
        removeItem: () => {},
        setItem() {
          if (quotaFull) throw new Error("Quota full");
        },
      },
      onError: () => {},
    },
  });
  const results: unknown[] = [];
  const autosave = startFormAutosave(session, {
    delayMs,
    onResult(result) {
      results.push(result);
    },
  });
  session.setAnswer("name", "Alex");
  await vi.advanceTimersByTimeAsync(4 * delayMs);
  expect(results).toEqual([{ kind: "blocked", reason: "recovery_unavailable" }]);
  session.setAnswer("name", "Ada");
  await vi.advanceTimersByTimeAsync(3 * delayMs);
  expect(results).toHaveLength(2);
  quotaFull = false;
  expect(await autosave.flush()).toEqual(committed(1));
  expect(session.getSnapshot().dirty).toBe(false);
  autosave.stop();
});

it.each(["save", "checkpoint"])(
  "saves a correction after a manual %s refused an older value",
  async (kind) => {
    let refuse!: (result: SubmitResult) => void;
    const pending = new Promise<SubmitResult>((resolve) => {
      refuse = resolve;
    });
    const submit = vi
      .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(committed(1));
    const session = createFormSession({ initial: { form }, transport: { submit } });
    const autosave = startFormAutosave(session, { delayMs });
    session.setAnswer("name", "old");
    const saving = kind === "save" ? session.save() : session.captureCheckpoint("contact");
    session.setAnswer("name", "corrected");
    refuse({ kind: "rejected", problem: { code: "INVALID_ANSWERS" } });
    expect((await saving).kind).toBe("rejected");
    await vi.advanceTimersByTimeAsync(delayMs);
    expect(submit.mock.calls[1]?.[0]).toMatchObject({ answers: { name: "corrected" } });
    expect(session.getSnapshot().dirty).toBe(false);
    autosave.stop();
  },
);

it.each(["corrected", "unchanged", "deferred"])(
  "handles %s edits after a recovered save is rejected",
  async (mode) => {
    let data: string | null = null;
    const storage = {
      getItem: () => data,
      setItem(_key: string, value: string) {
        data = value;
      },
      removeItem() {
        data = null;
      },
    };
    const submit = vi
      .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ kind: "rejected", problem: { code: "INVALID_ANSWERS" } })
      .mockResolvedValueOnce(committed(1));
    const open = () =>
      createFormSession({
        initial: { form },
        draftMode: "partial",
        publication: {
          ref: form,
          definition: {
            formatVersion: 1,
            fields: [
              { id: "company", type: "text", label: "Company" },
              { id: "email", type: "email", label: "Email" },
            ],
          },
        },
        recovery: { storage, key: "draft", ttlMs: 60000, retainSave: true, onError: vi.fn() },
        transport: { submit },
      });
    const first = open();
    first.setAnswer("company", "old");
    if (mode === "deferred") first.setEditingValue(["email"], "unfinished@");
    await first.save();
    if (mode === "corrected") first.setAnswer("company", "new");
    const second = open();
    const autosave = startFormAutosave(second, { delayMs });
    const restored = second.restoreDraftEdits();
    if (restored.kind !== "uncertain") throw new Error("Expected pending save");
    await second.retryRecoveredSave(restored.reference);
    await vi.advanceTimersByTimeAsync(2 * delayMs);
    if (mode === "corrected")
      expect(submit.mock.calls[2]?.[0]).toMatchObject({ answers: { company: "new" } });
    else expect(submit).toHaveBeenCalledTimes(2);
    autosave.stop();
  },
);
