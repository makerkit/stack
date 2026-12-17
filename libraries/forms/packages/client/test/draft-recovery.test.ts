import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type { DraftRecovery, FormSessionInitial } from "../src/index.ts";

const form = { id: "f", revisionId: "r" };
const definition = {
  formatVersion: 1,
  fields: [
    { id: "email", label: "Email", type: "email" },
    { id: "company", label: "Company", type: "text" },
  ],
} as const;
function fixture(retainSave = false) {
  const requests: unknown[] = [];
  const data = new Map<string, string>();
  const recovery: DraftRecovery = {
    key: "unique-collector-attempt",
    ttlMs: 60_000,
    retainSave,
    storage: {
      setItem(key, value) {
        data.set(key, value);
      },
      getItem(key) {
        return data.get(key) ?? null;
      },
      removeItem(key) {
        data.delete(key);
      },
    },
    onError(error) {
      throw error;
    },
  };
  function open(initial: FormSessionInitial = { form }) {
    return createFormSession({
      initial,
      publication: { ref: form, definition },
      draftMode: "partial",
      recovery,
      transport: {
        async submit(request) {
          requests.push(request);
          throw new Error("offline");
        },
      },
    });
  }
  return { open, data, requests };
}

const draft = {
  submission: { form, ref: { id: "d", version: 1 }, status: "draft", answers: { company: "Acme" } },
} as const;

it("reloads an interrupted initial save only after receipt lookup against the saved draft", async () => {
  const { open, data } = fixture();
  const original = open();
  original.setAnswer("company", "Acme");
  original.setEditingValue(["email"], "alex@");
  await original.save();
  const fresh = open(draft);
  const result = fresh.restoreDraftEdits();
  if (result.kind !== "uncertain") throw new Error("Missing write reference");
  expect(await fresh.save()).toEqual({ kind: "blocked", reason: "reconciling" });
  const receipt = {
    reference: result.reference,
    result: { status: "draft", submission: draft.submission.ref, replayed: true },
  } as const;
  expect(
    fresh.restoreDraftEdits({
      receipt: { ...receipt, reference: { ...result.reference, idempotencyKey: "other" } },
    }).kind,
  ).toBe("blocked");
  expect(fresh.restoreDraftEdits({ receipt })).toEqual({ kind: "restored" });
  expect(fresh.getSnapshot().answers).toEqual({ company: "Acme", email: "alex@" });
  fresh.markErased();
  expect(data.size).toBe(0);
  expect(fresh.getSnapshot().answers).toEqual({});
  expect((await fresh.save()).kind).toBe("blocked");
});

it("requires a decision before overwriting a newer conflicting answer", () => {
  const { open } = fixture();
  const original = open(draft);
  original.setEditingValue(["email"], "alex@");
  original.clearAnswer("company");
  const fresh = open({
    submission: {
      ...draft.submission,
      ref: { id: "d", version: 2 },
      answers: { company: "Updated" },
    },
  });
  expect(fresh.restoreDraftEdits().kind).toBe("conflict");
  expect(fresh.getSnapshot().answers).toEqual({ company: "Updated" });
  expect(fresh.restoreDraftEdits({ resolutions: { company: "take-server" } })).toEqual({
    kind: "restored",
  });
  expect(fresh.getSnapshot().answers).toEqual({ company: "Updated", email: "alex@" });
});

it("expires local edits and never restores answers into another draft", () => {
  vi.useFakeTimers();
  try {
    const { open, data } = fixture();
    open(draft).setEditingValue(["email"], "old@");
    expect(open().restoreDraftEdits()).toEqual({ kind: "blocked", reason: "mismatch" });
    vi.advanceTimersByTime(60_001);
    expect(open(draft).restoreDraftEdits()).toEqual({ kind: "expired" });
    expect(data.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("does not send a new write if the recovery reference cannot be recorded", async () => {
  const { open, data } = fixture();
  const fresh = open();
  fresh.setAnswer("company", "Acme");
  const saved = data.get("unique-collector-attempt");
  const set = vi.spyOn(data, "set").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  try {
    expect(await fresh.save()).toEqual({ kind: "blocked", reason: "recovery_unavailable" });
    expect(fresh.getSnapshot().dirty).toBe(true);
    expect(data.get("unique-collector-attempt")).toBe(saved);
  } finally {
    set.mockRestore();
  }
});

it("retries the same unacknowledged save after reload while preserving newer edits", async () => {
  const { open, requests } = fixture(true);
  const original = open(draft);
  original.clearAnswer("company");
  original.setEditingValue(["email"], "alex@");
  await original.save();
  original.setAnswer("company", "Updated");
  const fresh = open(draft);
  const state = fresh.restoreDraftEdits();
  if (state.kind !== "uncertain") throw new Error("Missing receipt reference");
  expect(
    (await fresh.retryRecoveredSave({ ...state.reference, idempotencyKey: "wrong" })).kind,
  ).toBe("blocked");
  expect(await fresh.retryRecoveredSave(state.reference)).toEqual({ kind: "uncertain" });
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(fresh.getSnapshot().answers).toEqual({ company: "Updated", email: "alex@" });
});

it("never retries an expired journal or an interrupted finalization", async () => {
  for (const intent of ["save", "finalize"] as const) {
    const { open, requests, data } = fixture(true);
    const original = open();
    original.setAnswer("company", "Private");
    await original[intent]();
    const fresh = open();
    const state = fresh.restoreDraftEdits();
    if (state.kind !== "uncertain") throw new Error("Missing receipt reference");
    if (intent === "save") {
      for (const [key, json] of data)
        data.set(key, JSON.stringify({ ...JSON.parse(json), expiresAt: 1 }));
    }
    expect((await fresh.retryRecoveredSave(state.reference)).kind).toBe("blocked");
    expect(fresh.restoreDraftEdits().kind).toBe("uncertain");
    expect(JSON.stringify([...data.values()])).not.toContain("Private");
    expect(requests).toHaveLength(1);
  }
});

it("keeps a cleared prefill absent across repeated reloads before the first save", () => {
  const { open } = fixture();
  const initial = { form, answers: { company: "Acme" } };
  open(initial).clearAnswer("company");
  for (let i = 0; i < 2; i++) {
    const restored = open(initial);
    expect(restored.restoreDraftEdits().kind).toBe("restored");
    expect(restored.getSnapshot().answers).toEqual({});
  }
});

it("retains the exact first save including prefills after restoring local edits", async () => {
  const { open, requests } = fixture(true);
  const initial = { form, answers: { company: "Acme" } };
  open(initial).setAnswer("email", "ada@example.com");
  const restored = open(initial);
  expect(restored.restoreDraftEdits().kind).toBe("restored");
  await restored.save();
  const retry = open({ form, answers: { company: "Changed" } });
  const state = retry.restoreDraftEdits();
  if (state.kind !== "uncertain") throw new Error("Expected pending save");
  await retry.retryRecoveredSave(state.reference);
  expect(requests[0]).toMatchObject({ answers: { company: "Acme", email: "ada@example.com" } });
  expect(requests[1]).toEqual(requests[0]);
});

it("clears an amendment journal when the matching submission becomes final without its predecessor", async () => {
  const { open, data } = fixture();
  const amendment = { submission: { ...draft.submission, amendsSubmissionId: "previous" } };
  const finalized = {
    submission: { ...draft.submission, status: "finalized", ref: { id: "d", version: 2 } },
  } as const;
  const editing = open(amendment);
  editing.setAnswer("company", "New");
  expect(open(draft).restoreDraftEdits()).toEqual({ kind: "blocked", reason: "mismatch" });
  expect(
    open({
      submission: { ...finalized.submission, ref: { id: "other", version: 2 } },
    }).restoreDraftEdits().kind,
  ).toBe("blocked");
  expect(open(finalized).restoreDraftEdits()).toEqual({ kind: "finalized" });
  expect(data.size).toBe(0);
  await open(amendment).finalize();
  const state = open(amendment).restoreDraftEdits();
  if (state.kind !== "uncertain") throw new Error("Expected pending finalization");
  const fresh = open(finalized);
  expect(
    fresh.restoreDraftEdits({
      receipt: {
        reference: state.reference,
        result: { status: "finalized", submission: finalized.submission.ref, replayed: true },
      },
    }),
  ).toEqual({ kind: "finalized" });
  expect(data.size).toBe(0);
  expect(fresh.getSnapshot().recoveryPending).toBe(false);
});

it("keeps unfinished text beyond the submission limit separate from a recoverable save", async () => {
  const { open, requests } = fixture(true);
  const original = open();
  const unfinished = "a".repeat(4097);
  original.setEditingValue(["company"], unfinished);
  original.setAnswer("email", "sample@example.com");
  await original.save();
  expect(requests[0]).toMatchObject({ answers: { email: "sample@example.com" } });
  expect(requests[0]).not.toHaveProperty("answers.company");

  const fresh = open();
  const pending = fresh.restoreDraftEdits();
  expect(pending.kind).toBe("uncertain");
  if (pending.kind !== "uncertain") throw new Error("Missing pending save");
  await fresh.retryRecoveredSave(pending.reference);
  expect(requests[1]).toEqual(requests[0]);
  expect(fresh.getSnapshot().answers.company).toBe(unfinished);
});

it("preserves the last prefill clear after a retained save is reconciled as uncommitted", async () => {
  const { open, requests } = fixture(true);
  const initial = { form, answers: { company: "Acme" } };
  const original = open(initial);
  original.clearAnswer("company");
  await original.save();
  const retry = open(initial);
  const pending = retry.restoreDraftEdits();
  if (pending.kind !== "uncertain") throw new Error("Expected a pending save");
  await retry.retryRecoveredSave(pending.reference);
  expect(requests[1]).toEqual(requests[0]);
  retry.abandon();
  expect(retry.reconcile(null)).toEqual({ kind: "reconciled" });
  const fresh = open(initial);
  expect(fresh.restoreDraftEdits()).toEqual({ kind: "restored" });
  expect(fresh.getSnapshot().answers).toEqual({});
});

it("keeps edits blocked while journal reads fail and lets the respondent retry", async () => {
  let unavailable = true;
  const onError = vi.fn();
  const storage = {
    getItem() {
      if (unavailable) throw new Error("Storage unavailable");
      return null;
    },
    setItem: vi.fn(),
    removeItem: vi.fn(),
  };
  const session = createFormSession({
    initial: { form },
    publication: { ref: form, definition },
    draftMode: "partial",
    recovery: { storage, key: "read", ttlMs: 60000, onError },
    transport: { submit: vi.fn() },
  });
  expect(session.getSnapshot().recoveryPending).toBe(true);
  expect(session.restoreDraftEdits()).toEqual({ kind: "blocked", reason: "recovery_unavailable" });
  expect((await session.save()).kind).toBe("blocked");
  expect(onError).toHaveBeenCalledTimes(2);
  unavailable = false;
  expect(session.restoreDraftEdits()).toEqual({ kind: "empty" });
  expect(session.getSnapshot().recoveryPending).toBe(false);
});

it("merges independent multi-lookup additions the same way after a reload", () => {
  const products = {
    type: "multi_lookup",
    id: "products",
    label: "Products",
    source: { id: "catalog", version: 1 },
  } as const;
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
  function resume(version: number, values: string[]) {
    return createFormSession({
      initial: {
        submission: {
          form,
          ref: { id: "d", version },
          status: "draft",
          answers: { products: values },
        },
      },
      publication: { ref: form, definition: { formatVersion: 1, fields: [products] } },
      draftMode: "partial",
      recovery: { storage, key: "lookup", ttlMs: 60000, onError: vi.fn() },
      transport: { submit: vi.fn() },
    });
  }
  resume(1, ["42"]).setAnswer("products", ["42", "local"]);
  const fresh = resume(2, ["42", "remote"]);
  expect(fresh.restoreDraftEdits()).toEqual({ kind: "restored" });
  expect(fresh.getSnapshot().answers.products).toEqual(["42", "local", "remote"]);
});

it.each(["whole", "cell"])(
  "recovers an overlong repeat edit made through the %s API",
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
    const submit = vi.fn(async () => {
      throw new Error("lost");
    });
    function open() {
      return createFormSession({
        initial: { form },
        publication: {
          ref: form,
          definition: {
            formatVersion: 2,
            steps: [
              {
                id: "s",
                fields: [
                  {
                    type: "repeat",
                    id: "people",
                    label: "People",
                    maxItems: 2,
                    fields: [{ id: "name", label: "Name", type: "text" }],
                  },
                  ...definition.fields,
                ],
              },
            ],
          },
        },
        draftMode: "partial",
        recovery: { storage, key: "edit", ttlMs: 60000, retainSave: true, onError: vi.fn() },
        transport: { submit },
      });
    }
    const first = open();
    const text = "a".repeat(4097);
    first.setAnswer("people", [{ id: "p", values: { name: mode === "whole" ? text : "" } }]);
    if (mode === "cell") first.setEditingValue(["people", "p", "name"], text);
    first.setAnswer("company", "A");
    await first.save();
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ answers: { company: "A" } }));
    const fresh = open();
    const pending = fresh.restoreDraftEdits();
    expect(pending.kind).toBe("uncertain");
    if (pending.kind !== "uncertain") throw new Error("Missing write");
    await fresh.retryRecoveredSave(pending.reference);
    expect(fresh.getSnapshot().answers.people).toEqual([{ id: "p", values: { name: text } }]);
    fresh.setEditingValue(["people", "p", "name"], "Corrected");
    expect(fresh.getSnapshot().answers.people).toEqual([
      { id: "p", values: { name: "Corrected" } },
    ]);
  },
);

it.each(["duplicate", "sparse"])(
  "never replaces a pending reference with a %s repeat journal",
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
    const submit = vi.fn(async () => {
      throw new Error("lost");
    });
    const onError = vi.fn();
    const open = () =>
      createFormSession({
        initial: { form },
        publication: {
          ref: form,
          definition: {
            formatVersion: 2,
            steps: [
              {
                id: "s",
                fields: [
                  {
                    type: "repeat",
                    id: "people",
                    label: "People",
                    maxItems: 2,
                    fields: [{ id: "name", label: "Name", type: "text" }],
                  },
                  ...definition.fields,
                ],
              },
            ],
          },
        },
        draftMode: "partial",
        recovery: { storage, key: "bad", ttlMs: 60000, retainSave: true, onError },
        transport: { submit },
      });
    const original = open();
    original.setAnswer("company", "A");
    await original.save();
    const repeated = { id: "dup", values: { name: "A" } };
    const rows: (typeof repeated)[] = [];
    if (mode === "sparse") rows.length = 1;
    else rows.push(repeated, repeated);
    original.setAnswer("people", rows);
    expect(open().restoreDraftEdits()).toMatchObject({ kind: "uncertain" });
    await Promise.resolve();
    expect(onError).toHaveBeenCalled();
  },
);
