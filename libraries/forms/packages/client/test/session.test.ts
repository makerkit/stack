import type { DraftRef, PreviewProgressRequest, Receipt, SubmitRequest } from "@makerkit/forms";
import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type {
  FormTransport,
  FormWriteReference,
  PreviewResult,
  SubmitResult,
} from "../src/index.ts";

const form = { id: "form", revisionId: "revision-one" };

function committed(version: number, status: Receipt["status"] = "draft"): SubmitResult {
  return {
    kind: "committed",
    receipt: { submission: { id: "response", version }, status, replayed: false },
  };
}

function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("keeps the reviewed token and the exact request on an uncertain finalization retry", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("Connection dropped"))
    .mockResolvedValueOnce(committed(2, "finalized"));
  const draft = { id: "response", version: 1 };
  const session = createFormSession({
    initial: { submission: { ref: draft, form, status: "draft", answers: {} } },
    transport: { submit },
  });
  const options = { expectedPreviewToken: "a".repeat(64) };
  const first = session.finalize(options);
  expect(session.finalize(options)).toBe(first);
  await expect(session.finalize()).resolves.toEqual({ kind: "blocked", reason: "busy" });
  await expect(first).resolves.toEqual({ kind: "uncertain" });
  await expect(session.retry()).resolves.toEqual(committed(2, "finalized"));
  expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    submission: draft,
    intent: "finalize",
    expectedPreviewToken: options.expectedPreviewToken,
  });
});

it("coalesces saves and sends edits made during a save against the committed draft version", async () => {
  const first = delayed<SubmitResult>();
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockReturnValueOnce(first.promise).mockResolvedValueOnce(committed(2));
  const requestId = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("second");
  const session = createFormSession({ initial: { form }, transport: { submit }, requestId });

  session.setAnswer("name", "First name");
  const saved = session.save();
  session.setAnswer("name", "Updated name");
  expect(session.save()).toBe(saved);
  expect(session.getSnapshot()).toMatchObject({
    status: "saving",
    dirty: true,
    answers: { name: "Updated name" },
  });

  first.resolve(committed(1));
  await saved;
  expect(submit).toHaveBeenNthCalledWith(1, {
    form,
    intent: "save",
    answers: { name: "First name" },
    idempotencyKey: "first",
    requestExpiresAt: expect.any(Number),
  });
  expect(session.getSnapshot().dirty).toBe(true);

  await session.save();
  expect(submit).toHaveBeenNthCalledWith(2, {
    submission: { id: "response", version: 1 },
    changes: { set: { name: "Updated name" }, clear: [] },
    intent: "save",
    idempotencyKey: "second",
    requestExpiresAt: expect.any(Number),
  });
  expect(session.getSnapshot()).toMatchObject({
    submission: { id: "response", version: 2 },
    dirty: false,
  });
});

it("retries the identical command after losing the response, even if repeat answers change", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValueOnce({
    kind: "committed",
    receipt: { submission: { id: "response", version: 1 }, status: "draft", replayed: true },
  });
  const requestId = vi.fn(() => "same-request");
  const session = createFormSession({ initial: { form }, transport: { submit }, requestId });
  const contacts = [{ id: "billing", values: { name: "Alex" } }];
  session.setAnswer("contacts", contacts);
  contacts[0]!.values.name = "Changed by caller";

  expect(await session.save()).toEqual({ kind: "uncertain" });
  expect(session.getSnapshot().status).toBe("uncertain");
  session.setAnswer("contacts", contacts);
  expect(await session.finalize()).toEqual({ kind: "blocked", reason: "requires_retry" });
  expect(await session.retry()).toMatchObject({ kind: "committed", receipt: { replayed: true } });

  expect(requestId).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    answers: { contacts: [{ id: "billing", values: { name: "Alex" } }] },
  });
  expect(session.getSnapshot()).toMatchObject({
    dirty: true,
    answers: { contacts: [{ id: "billing", values: { name: "Changed by caller" } }] },
  });
});

it("waits for a save before finalizing and applies changes made during the save", async () => {
  const first = delayed<SubmitResult>();
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockReturnValueOnce(first.promise).mockResolvedValueOnce(committed(2, "finalized"));
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId: vi.fn().mockReturnValueOnce("save").mockReturnValueOnce("finish"),
  });
  session.setAnswer("name", "Alex");
  const saving = session.save();
  const finalizing = session.finalize();
  session.clearAnswer("name");
  first.resolve(committed(1));
  await saving;
  await finalizing;

  expect(submit).toHaveBeenNthCalledWith(2, {
    submission: { id: "response", version: 1 },
    changes: { set: {}, clear: ["name"] },
    intent: "finalize",
    idempotencyKey: "finish",
    requestExpiresAt: expect.any(Number),
  });
  expect(session.getSnapshot()).toMatchObject({ status: "finalized", dirty: false });
  expect(await session.save()).toEqual({ kind: "blocked", reason: "finalized" });
});

it("preserves local answers and stops sending writes after a stale revision", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockResolvedValue({ kind: "rejected", problem: { code: "STALE_REVISION" } });
  const session = createFormSession({
    initial: {
      submission: {
        form,
        ref: { id: "response", version: 2 },
        status: "draft",
        answers: { name: "Saved" },
      },
    },
    transport: { submit },
    requestId: () => "edit",
  });
  session.setAnswer("name", "Local");
  await session.save();
  expect(session.getSnapshot()).toMatchObject({
    form,
    submission: { id: "response", version: 2 },
    answers: { name: "Local" },
    status: "conflict",
    dirty: true,
    problem: { code: "STALE_REVISION" },
  });
  expect(await session.save()).toEqual({ kind: "blocked", reason: "conflict" });
  expect(submit).toHaveBeenCalledTimes(1);
});

it("restores a rejected patch while keeping newer answers and exposes issue paths", async () => {
  const first = delayed<SubmitResult>();
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockReturnValueOnce(first.promise).mockResolvedValueOnce(committed(3));
  const requestId = vi.fn().mockReturnValueOnce("first").mockReturnValueOnce("corrected");
  const session = createFormSession({
    initial: {
      submission: {
        form,
        ref: { id: "response", version: 2 },
        status: "draft",
        answers: {},
      },
    },
    transport: { submit },
    requestId,
  });
  const notify = vi.fn();
  const unsubscribe = session.subscribe(notify);
  session.setAnswer("email", "bad");
  session.setAnswer("name", "Alex");
  const saving = session.save();
  session.setAnswer("email", "alex@example.test");
  const problem = {
    code: "INVALID_ANSWERS",
    issues: [{ code: "invalid_format", path: ["email"] }],
  } as const;
  first.resolve({ kind: "rejected", problem });
  await saving;
  expect(session.getSnapshot()).toMatchObject({ problem, status: "editing", dirty: true });
  expect(notify).toHaveBeenCalled();
  unsubscribe();

  await session.save();
  expect(submit).toHaveBeenNthCalledWith(2, {
    submission: { id: "response", version: 2 },
    changes: { set: { email: "alex@example.test", name: "Alex" }, clear: [] },
    intent: "save",
    idempotencyKey: "corrected",
    requestExpiresAt: expect.any(Number),
  });
  expect(session.getSnapshot().problem).toBeNull();
});

it.each([committed(1), committed(3, "finalized")])(
  "keeps the original command when a transport returns an unrecognized receipt",
  async (unrecognized) => {
    const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
    submit.mockResolvedValueOnce(unrecognized).mockResolvedValueOnce(committed(1, "finalized"));
    const session = createFormSession({ initial: { form }, transport: { submit } });

    expect(await session.finalize()).toEqual({ kind: "uncertain" });
    expect(session.getSnapshot().status).toBe("uncertain");
    expect(await session.retry()).toMatchObject({ kind: "committed" });
    expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
  },
);

it("isolates snapshot subscribers and a failing diagnostics callback", async () => {
  const firstFailure = new Error("synchronous");
  const secondFailure = new Error("asynchronous");
  const onSubscriberError = vi.fn(async () => {
    throw new Error("Reporter failed");
  });
  const session = createFormSession({
    initial: { form },
    transport: { submit: vi.fn() },
    onSubscriberError,
  });
  session.subscribe(() => {
    throw firstFailure;
  });
  session.subscribe(async () => {
    throw secondFailure;
  });
  const notified = vi.fn();
  session.subscribe(notified);

  session.setAnswer("email", "respondent@example.test");
  await Promise.resolve();
  await Promise.resolve();
  expect(notified).toHaveBeenCalledOnce();
  expect(onSubscriberError.mock.calls).toEqual([[firstFailure], [secondFailure]]);
  expect(session.getSnapshot().answers).toEqual({ email: "respondent@example.test" });
});

function ready(fieldId: string, submission?: DraftRef): PreviewResult {
  return {
    kind: "ready",
    progress: {
      form,
      ...(submission && { submission }),
      steps: [{ id: "contact", fieldIds: [fieldId], requiredFieldIds: [], complete: true }],
      complete: true,
      canSave: true,
      draftIssues: [],
    },
  };
}

it("applies only the newest preview, and clears it when answers change", async () => {
  const first = delayed<PreviewResult>();
  const second = delayed<PreviewResult>();
  const preview = vi.fn<(request: PreviewProgressRequest) => Promise<PreviewResult>>();
  preview.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const session = createFormSession({
    initial: { form },
    transport: { submit: vi.fn(), preview },
  });

  session.setAnswer("market", "US");
  const us = session.preview();
  session.setAnswer("market", "GB");
  const gb = session.preview();
  expect(preview).toHaveBeenNthCalledWith(1, { form, answers: { market: "US" } });
  expect(preview).toHaveBeenNthCalledWith(2, { form, answers: { market: "GB" } });

  const ukResult = ready("companyNumber");
  second.resolve(ukResult);
  expect(await gb).toEqual(ukResult);
  first.resolve(ready("state"));
  expect(await us).toEqual({ kind: "obsolete" });
  expect(session.getSnapshot().progress?.steps[0]?.fieldIds).toEqual(["companyNumber"]);

  session.setAnswer("market", "CA");
  expect(session.getSnapshot().progress).toBeNull();
});

it("invalidates a preview while saving and checks the server's draft version", async () => {
  const ref = { id: "response", version: 2 };
  const first = delayed<PreviewResult>();
  const pendingSave = delayed<SubmitResult>();
  const preview = vi.fn<(request: PreviewProgressRequest) => Promise<PreviewResult>>();
  preview.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ready("email", ref));
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockReturnValueOnce(pendingSave.promise);
  const session = createFormSession({
    initial: { submission: { ref, form, status: "draft", answers: { email: "old@example.test" } } },
    transport: { submit, preview },
    requestId: () => "save",
  });

  session.clearAnswer("email");
  const waiting = session.preview();
  expect(preview).toHaveBeenCalledWith({ submission: ref, changes: { set: {}, clear: ["email"] } });

  const saving = session.save();
  first.resolve(ready("email", ref));
  expect(await waiting).toEqual({ kind: "obsolete" });
  expect(await session.preview()).toEqual({ kind: "unavailable", reason: "busy" });
  pendingSave.resolve(committed(3));
  await saving;

  expect(await session.preview()).toEqual({ kind: "unavailable", reason: "transport" });
  expect(session.getSnapshot().progress).toBeNull();
  expect(session.getSnapshot().status).toBe("editing");
});

it("rebases disjoint edits after a stale write and sends only the remaining changes", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "STALE_REVISION" } })
    .mockResolvedValueOnce(committed(4));
  const session = createFormSession({
    initial: {
      submission: {
        ref: { id: "response", version: 2 },
        form,
        status: "draft",
        answers: { email: "old@example.test", company: "Old company" },
      },
    },
    transport: { submit },
    requestId: vi.fn().mockReturnValueOnce("stale").mockReturnValueOnce("rebased"),
  });

  session.setAnswer("email", "new@example.test");
  await session.save();
  expect(
    session.rebase({
      ref: { id: "response", version: 3 },
      form,
      status: "draft",
      answers: { email: "old@example.test", company: "New company" },
    }),
  ).toEqual({ kind: "rebased" });
  expect(session.getSnapshot()).toMatchObject({
    answers: { email: "new@example.test", company: "New company" },
    status: "editing",
    dirty: true,
    problem: null,
  });

  await session.save();
  expect(submit).toHaveBeenNthCalledWith(2, {
    submission: { id: "response", version: 3 },
    changes: { set: { email: "new@example.test" }, clear: [] },
    intent: "save",
    idempotencyKey: "rebased",
    requestExpiresAt: expect.any(Number),
  });
});

it("reports overlapping edits and clears without mutating the local session until resolved", () => {
  const initial = {
    ref: { id: "response", version: 2 },
    form,
    status: "draft",
    answers: { company: "Old company", region: "US", email: "old@example.test" },
  } as const;
  const session = createFormSession({
    initial: { submission: initial },
    transport: { submit: vi.fn() },
  });
  session.clearAnswer("region");
  session.setAnswer("company", "Local company");
  session.setAnswer("email", "shared@example.test");
  const before = session.getSnapshot();
  const latest = {
    ...initial,
    ref: { id: "response", version: 3 },
    answers: { company: "Server company", region: "GB", email: "shared@example.test" },
  };
  expect(session.rebase(latest)).toEqual({
    kind: "conflict",
    fields: [
      { fieldId: "region", base: "US", local: undefined, server: "GB" },
      { fieldId: "company", base: "Old company", local: "Local company", server: "Server company" },
    ],
    conflicts: [
      { kind: "answer", path: ["region"], base: "US", local: undefined, server: "GB" },
      {
        kind: "answer",
        path: ["company"],
        base: "Old company",
        local: "Local company",
        server: "Server company",
      },
    ],
  });
  expect(session.getSnapshot()).toBe(before);
  expect(session.rebase(latest, { region: "keep-local" })).toMatchObject({ kind: "conflict" });
  expect(session.getSnapshot()).toBe(before);

  expect(session.rebase(latest, { region: "keep-local", company: "take-server" })).toEqual({
    kind: "rebased",
  });
  expect(session.getSnapshot().answers).toEqual({
    company: "Server company",
    email: "shared@example.test",
  });
  expect(session.getSnapshot().dirty).toBe(true);
});

it("preserves repeat ordering and combines a row deletion with independent edits", () => {
  const contacts = [
    { id: "one", values: { name: "Alex", email: "alex@example.test" } },
    { id: "two", values: { name: "Sam" } },
  ];
  const initial = {
    ref: { id: "response", version: 1 },
    form,
    status: "draft",
    answers: { contacts },
  } as const;
  const session = createFormSession({
    initial: { submission: initial },
    transport: { submit: vi.fn() },
  });
  session.setAnswer("contacts", [...contacts].reverse());
  const latest = {
    ...initial,
    ref: { id: "response", version: 2 },
    answers: {
      contacts: [
        { id: "one", values: { email: "alex@example.test", name: "Alex" } },
        { id: "two", values: { name: "Sam" } },
      ],
    },
  } as const;
  expect(session.rebase(latest)).toEqual({ kind: "rebased" });
  expect(session.getSnapshot().answers.contacts).toEqual([...contacts].reverse());

  expect(
    session.rebase({
      ...latest,
      ref: { id: "response", version: 3 },
      answers: { contacts: [{ id: "two", values: { name: "Different" } }] },
    }),
  ).toEqual({ kind: "rebased" });
  expect(session.getSnapshot().answers.contacts).toEqual([
    { id: "two", values: { name: "Different" } },
  ]);
  expect(session.getSnapshot().dirty).toBe(false);
});

it("keeps uncertain commands intact and refuses to rebase onto a different or finalized draft", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockRejectedValueOnce(new Error("Response lost")).mockResolvedValueOnce(committed(2));
  const initial = {
    ref: { id: "response", version: 1 },
    form,
    status: "draft",
    answers: { name: "Alex" },
  } as const;
  const latest = { ...initial, ref: { id: "response", version: 3 } };
  const session = createFormSession({ initial: { submission: initial }, transport: { submit } });

  await session.save();
  expect(session.rebase(latest)).toEqual({ kind: "blocked", reason: "pending_write" });
  await session.retry();
  expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
  expect(session.rebase({ ...latest, form: { ...form, revisionId: "other" } })).toEqual({
    kind: "blocked",
    reason: "different_draft",
  });
  expect(session.rebase({ ...latest, status: "finalized" })).toEqual({
    kind: "blocked",
    reason: "finalized",
  });
  expect(session.rebase(initial)).toEqual({ kind: "blocked", reason: "not_newer" });
});

it("uses the saved snapshot as the rebase baseline when a newer local edit was already pending", async () => {
  const first = delayed<SubmitResult>();
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockReturnValue(first.promise);
  const session = createFormSession({ initial: { form }, transport: { submit } });
  session.setAnswer("name", "First");
  const saving = session.save();
  session.setAnswer("name", "Still editing");
  first.resolve(committed(1));
  await saving;

  expect(
    session.rebase({
      ref: { id: "response", version: 2 },
      form,
      status: "draft",
      answers: { name: "First", email: "other-tab@example.test" },
    }),
  ).toEqual({ kind: "rebased" });
  expect(session.getSnapshot().answers).toEqual({
    name: "Still editing",
    email: "other-tab@example.test",
  });
});

it("finalizes a correction as a new linked response and safely replays an uncertain result", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit
    .mockRejectedValueOnce(new Error("Response lost"))
    .mockResolvedValueOnce(committed(1, "finalized"));
  const session = createFormSession({
    initial: { form, answers: { name: "Original" }, amendsSubmissionId: "previous" },
    transport: { submit },
    requestId: () => "correction",
  });

  session.setAnswer("name", "Corrected");
  expect(await session.finalize()).toEqual({ kind: "uncertain" });
  expect(await session.retry()).toMatchObject({ kind: "committed" });
  expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
  expect(submit).toHaveBeenCalledWith({
    form,
    amendsSubmissionId: "previous",
    intent: "finalize",
    answers: { name: "Corrected" },
    idempotencyKey: "correction",
    requestExpiresAt: expect.any(Number),
  });
});

it("persists only recovery metadata before sending and reuses it after a storage failure", async () => {
  const approvals = delayed<void>();
  const persistWriteReference = vi.fn<(reference: FormWriteReference) => Promise<void>>();
  persistWriteReference.mockRejectedValueOnce(new Error("Storage unavailable"));
  persistWriteReference.mockReturnValueOnce(approvals.promise);

  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockResolvedValue(committed(1, "finalized"));
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId: () => "one-key",
    persistWriteReference,
  });
  session.setAnswer("email", "private@example.test");

  expect(await session.finalize()).toEqual({ kind: "uncertain" });
  expect(submit).not.toHaveBeenCalled();

  const retry = session.retry();
  await Promise.resolve();
  expect(persistWriteReference.mock.calls).toEqual([
    [{ form, intent: "finalize", idempotencyKey: "one-key" }],
    [{ form, intent: "finalize", idempotencyKey: "one-key" }],
  ]);
  expect(submit).not.toHaveBeenCalled();

  approvals.resolve(undefined);
  expect(await retry).toMatchObject({ kind: "committed", receipt: { status: "finalized" } });
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    form,
    intent: "finalize",
    idempotencyKey: "one-key",
    requestExpiresAt: expect.any(Number),
    answers: { email: "private@example.test" },
  });
});

it("keeps the outcome unknown when the server cannot recover an expired command", async () => {
  const submit = vi
    .fn<FormTransport["submit"]>()
    .mockRejectedValueOnce(new Error("Lost the response"))
    .mockResolvedValue({
      kind: "rejected",
      problem: { code: "SUBMISSION_WINDOW_EXPIRED" },
    });
  const requestId = vi.fn(() => "original-command");
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId,
    retryWindowMs: 15_000,
  });

  const startedAt = Date.now();
  await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
  const deadline = submit.mock.calls[0]?.[0].requestExpiresAt;
  expect(deadline).toBeGreaterThanOrEqual(startedAt + 15_000);
  expect(deadline).toBeLessThanOrEqual(Date.now() + 15_000);
  await expect(session.retry()).resolves.toEqual({
    kind: "uncertain",
    reason: "retry_window_expired",
  });
  await expect(session.finalize()).resolves.toEqual({ kind: "blocked", reason: "requires_retry" });
  expect(requestId).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
});

it("captures a checkpoint without coalescing a different save and preserves it on retry", async () => {
  const pending = delayed<SubmitResult>();
  const submit = vi
    .fn<FormTransport["submit"]>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      kind: "committed",
      receipt: {
        submission: { id: "response", version: 1 },
        status: "draft",
        replayed: true,
        checkpointStepId: "contact",
      },
    })
    .mockResolvedValueOnce(committed(2, "finalized"));
  const persistWriteReference = vi.fn();
  const requestId = vi.fn().mockReturnValueOnce("checkpoint-key").mockReturnValueOnce("finish-key");
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    persistWriteReference,
    requestId,
  });
  const event = vi.fn();
  session.subscribeEvents(event);

  session.setAnswer("email", "private@example.test");
  const first = session.captureCheckpoint("contact");
  expect(session.captureCheckpoint("contact")).toBe(first);
  await expect(session.captureCheckpoint("qualify")).resolves.toEqual({
    kind: "blocked",
    reason: "busy",
  });
  await expect(session.save()).resolves.toEqual({ kind: "blocked", reason: "busy" });
  session.setAnswer("note", "Changed while capturing");

  // An endpoint that drops the step from the receipt has an ambiguous outcome.
  pending.resolve(committed(1));
  await expect(first).resolves.toEqual({ kind: "uncertain" });
  await expect(session.retry()).resolves.toMatchObject({
    kind: "committed",
    receipt: { checkpointStepId: "contact" },
  });
  expect(submit.mock.calls[0]?.[0]).toBe(submit.mock.calls[1]?.[0]);
  expect(persistWriteReference.mock.calls[0]).toEqual([
    { form, intent: "save", idempotencyKey: "checkpoint-key", checkpointStepId: "contact" },
  ]);
  expect(event).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "write_finished",
      intent: "save",
      checkpointStepId: "contact",
      outcome: "committed",
      replayed: true,
    }),
  );
  expect(JSON.stringify(event.mock.calls)).not.toContain("private@example.test");
  expect(JSON.stringify(event.mock.calls)).not.toContain("checkpoint-key");

  await expect(session.finalize()).resolves.toMatchObject({ kind: "committed" });
  expect(submit.mock.calls[2]?.[0]).toMatchObject({
    submission: { id: "response", version: 1 },
    changes: { set: { note: "Changed while capturing" }, clear: [] },
    idempotencyKey: "finish-key",
  });
});

it("sets and clears nested fields by row ID after a reorder", async () => {
  const first = { id: "first", values: { sites: [{ id: "office", values: { city: "Tainan" } }] } };
  const second = { id: "second", values: { email: "second@example.test" } };
  const submit = vi.fn().mockResolvedValue(committed(1));
  const session = createFormSession({
    initial: { form, answers: { contacts: [first, second], company: "Fieldwork" } },
    transport: { submit },
  });

  session.editRepeat(["contacts"], { op: "reorder", itemIds: ["second", "first"] });
  session.setAnswerAt(["contacts", "first", "sites", "office", "city"], "Kaohsiung");
  session.setAnswerAt(["contacts", "second", "email"], undefined);
  session.setAnswerAt(["company"], undefined);
  expect(() => session.setAnswerAt(["contacts", "first"], "invalid")).toThrow(RangeError);
  expect(() => session.setAnswerAt(["contacts", "removed", "email"], "invalid")).toThrow(
    RangeError,
  );

  await session.save();
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      answers: {
        contacts: [
          { id: "second", values: {} },
          { id: "first", values: { sites: [{ id: "office", values: { city: "Kaohsiung" } }] } },
        ],
      },
    }),
  );
});

it("signals widget hydration only on initialization and a successful rebase", async () => {
  const draft = { id: "response", version: 1 };
  const submit = vi.fn().mockResolvedValue(committed(2));
  const preview = vi.fn().mockResolvedValue({
    kind: "ready",
    progress: {
      form,
      submission: draft,
      steps: [],
      complete: false,
      canSave: true,
      draftIssues: [],
    },
  });
  const session = createFormSession({
    initial: {
      submission: { form, ref: draft, status: "draft", answers: { company: "Original" } },
    },
    transport: { submit, preview },
  });
  const initial = session.getSnapshot().hydration;

  expect(initial).toEqual({ source: "resume", answers: { company: "Original" } });
  session.setAnswerAt(["notes"], "Local");
  await session.preview();
  await session.save();
  expect(session.getSnapshot().hydration).toBe(initial);

  session.setAnswerAt(["notes"], "Keep these edits");
  const latest = {
    ref: { ...draft, version: 3 },
    form,
    status: "draft" as const,
    answers: { company: "Remote", notes: "Local" },
  };
  expect(
    session.rebase({ ...latest, answers: { company: "Remote", notes: "Conflict" } }).kind,
  ).toBe("conflict");
  expect(session.getSnapshot().hydration).toBe(initial);
  expect(session.rebase(latest)).toEqual({ kind: "rebased" });
  expect(session.getSnapshot().hydration).toEqual({
    source: "rebase",
    answers: { company: "Remote", notes: "Keep these edits" },
  });
  expect(initial.answers).toEqual({ company: "Original" });

  const amendment = createFormSession({
    initial: { form, answers: initial.answers, amendsSubmissionId: "original" },
    transport: { submit },
  });
  expect(amendment.getSnapshot().hydration).toEqual({
    source: "amendment",
    answers: initial.answers,
  });
  expect(
    createFormSession({ initial: { form }, transport: { submit } }).getSnapshot().hydration.source,
  ).toBe("new");
});

it("settles a retry only on a Forms refusal, not on one from in front of Forms", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "UNAUTHENTICATED" } })
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "COLLECTION_CLOSED" } });
  const session = createFormSession({ initial: { form }, transport: { submit } });

  await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
  await expect(session.retry()).resolves.toEqual({ kind: "uncertain" });
  expect(session.getSnapshot()).toMatchObject({
    status: "uncertain",
    problem: { code: "UNAUTHENTICATED" },
  });
  // Forms looked up the key and refused the command, so no earlier attempt committed.
  await expect(session.retry()).resolves.toEqual({
    kind: "rejected",
    problem: { code: "COLLECTION_CLOSED" },
  });
  expect(session.getSnapshot().status).toBe("editing");
  expect(new Set(submit.mock.calls.map(([request]) => request.idempotencyKey)).size).toBe(1);
});

it("keeps a retry pending when Forms cannot rule out an earlier commit", async () => {
  for (const code of ["IDEMPOTENCY_CONFLICT", "TRANSACTION_BUSY"] as const) {
    const submit = vi
      .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce({ kind: "rejected", problem: { code } });
    const session = createFormSession({ initial: { form }, transport: { submit } });

    await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
    // If the earlier attempt committed, a fresh key would duplicate it.
    await expect(session.retry()).resolves.toEqual({ kind: "uncertain" });
    expect(session.getSnapshot()).toMatchObject({ status: "uncertain", problem: { code } });
    await expect(session.finalize()).resolves.toEqual({
      kind: "blocked",
      reason: "requires_retry",
    });
    expect(submit).toHaveBeenCalledTimes(2);
  }
});

it("abandons an uncertain write and returns its reference for the receipt lookup", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue({ kind: "rejected", problem: { code: "REQUEST_REJECTED" } });
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId: () => "stuck-key",
  });
  expect(session.abandon()).toBeNull();

  session.setAnswer("name", "Ada");
  const finalizing = session.finalize();
  expect(session.abandon(), "a write in flight cannot be abandoned").toBeNull();
  await expect(finalizing).resolves.toEqual({ kind: "uncertain" });
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(session.retry()).resolves.toEqual({ kind: "uncertain" });
  }

  expect(session.reconcile(null)).toEqual({ kind: "blocked", reason: "nothing_to_reconcile" });
  expect(session.abandon()).toEqual({ form, idempotencyKey: "stuck-key", intent: "finalize" });
  expect(session.getSnapshot()).toMatchObject({
    status: "reconciling",
    problem: null,
    dirty: true,
    answers: { name: "Ada" },
  });
  // Until the app reconciles, no write can mint a key that duplicates a committed one.
  await expect(session.finalize()).resolves.toEqual({ kind: "blocked", reason: "reconciling" });
  await expect(session.save()).resolves.toEqual({ kind: "blocked", reason: "reconciling" });
  await expect(session.retry()).resolves.toEqual({ kind: "blocked", reason: "nothing_to_retry" });
  expect(session.abandon()).toBeNull();

  // The receipt lookup found nothing and the app established that nothing committed.
  expect(session.reconcile(null)).toEqual({ kind: "reconciled" });
  expect(session.getSnapshot()).toMatchObject({ status: "editing", dirty: true });
  await expect(session.finalize()).resolves.toEqual({
    kind: "rejected",
    problem: { code: "REQUEST_REJECTED" },
  });
  expect(submit.mock.calls.at(-1)?.[0].idempotencyKey).toBe("stuck-key");
});

it("adopts the receipt of an abandoned write that committed", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  session.setAnswer("name", "Ada");
  await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
  session.abandon();

  const receiptOf = (result: SubmitResult) => (result.kind === "committed" ? result.receipt : null);
  expect(session.reconcile(receiptOf(committed(1, "draft")))).toEqual({
    kind: "blocked",
    reason: "mismatch",
  });
  expect(session.getSnapshot().status).toBe("reconciling");
  expect(session.reconcile(receiptOf(committed(1, "finalized")))).toEqual({ kind: "reconciled" });
  expect(session.getSnapshot()).toMatchObject({
    status: "finalized",
    submission: { id: "response", version: 1 },
    dirty: false,
  });
  expect(submit).toHaveBeenCalledTimes(1);
});

it("closes edits while an abandoned finalize waits and shows the answers it finalized", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  session.setAnswer("name", "Ada");
  await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
  session.abandon();

  // The abandoned finalize may have committed: an edit now could never be stored.
  expect(() => session.setAnswer("name", "Grace")).toThrow(
    expect.objectContaining({ name: "FormsError", code: "SUBMISSION_FINALIZED" }),
  );
  expect(() => session.editRepeat(["people"], { op: "remove", itemId: "p1" })).toThrow(
    expect.objectContaining({ code: "SUBMISSION_FINALIZED" }),
  );
  const receipt: Receipt = {
    submission: { id: "response", version: 1 },
    status: "finalized",
    replayed: true,
  };
  expect(session.reconcile(receipt)).toEqual({ kind: "reconciled" });
  expect(session.getSnapshot()).toMatchObject({
    status: "finalized",
    dirty: false,
    answers: { name: "Ada" },
  });
});

it("keeps draft previews blocked until reconciliation restores the pending patch", async () => {
  const ref = { id: "draft", version: 1 };
  const session = createFormSession({
    initial: { submission: { form, ref, status: "draft", answers: { name: "Ada" } } },
    transport: {
      submit: async () => {
        throw new Error("response lost");
      },
      preview: async (request) => {
        const cleared = request.changes?.clear?.includes("name");
        return ready(cleared ? "missing" : "present", ref);
      },
    },
  });
  session.clearAnswer("name");
  expect(await session.save()).toEqual({ kind: "uncertain" });
  session.abandon();
  expect(await session.preview()).toEqual({ kind: "unavailable", reason: "busy" });
  session.reconcile(null);
  expect(session.getSnapshot().progress).toBeNull();
  expect(await session.preview()).toEqual(ready("missing", ref));
});

it("reopens edits when an abandoned finalize did not commit", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"));
  const session = createFormSession({ initial: { form }, transport: { submit } });
  session.setAnswer("name", "Ada");
  await expect(session.finalize()).resolves.toEqual({ kind: "uncertain" });
  session.abandon();
  expect(session.reconcile(null)).toEqual({ kind: "reconciled" });
  session.setAnswer("name", "Grace");
  expect(session.getSnapshot()).toMatchObject({ status: "editing", answers: { name: "Grace" } });
});

it("settles as erased when the receipt lookup reports the abandoned write erased", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"));
  const session = createFormSession({
    initial: {
      submission: {
        form,
        ref: { id: "draft", version: 1 },
        status: "draft",
        answers: { name: "Grace" },
      },
    },
    transport: { submit },
  });
  const initial = session.getSnapshot().hydration;
  session.setAnswer("name", "Ada");
  await expect(session.save()).resolves.toEqual({ kind: "uncertain" });
  session.abandon();
  session.setAnswer("note", "typed while reconciling");

  expect(session.reconcile({ status: "erased" })).toEqual({ kind: "reconciled" });
  expect(session.getSnapshot().hydration).not.toBe(initial);
  expect(session.getSnapshot().hydration.answers).toEqual({});
  expect(session.getSnapshot()).toMatchObject({
    status: "erased",
    answers: {},
    dirty: false,
    problem: { code: "SUBMISSION_ERASED" },
  });
  await expect(session.save()).resolves.toEqual({ kind: "blocked", reason: "erased" });
  expect(() => session.setAnswer("name", "Ada")).toThrow(
    expect.objectContaining({ code: "SUBMISSION_ERASED" }),
  );
  expect(session.reconcile({ status: "erased" })).toEqual({
    kind: "blocked",
    reason: "nothing_to_reconcile",
  });
  expect(submit).toHaveBeenCalledTimes(1);
});

it("settles for good when the submission was erased, so nothing stores its answers again", async () => {
  const submit = vi
    .fn<(request: SubmitRequest) => Promise<SubmitResult>>()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValueOnce({ kind: "rejected", problem: { code: "SUBMISSION_ERASED" } });
  const preview = vi.fn();
  const session = createFormSession({ initial: { form }, transport: { submit, preview } });

  session.setAnswer("name", "Ada");
  await expect(session.save()).resolves.toEqual({ kind: "uncertain" });
  await expect(session.retry()).resolves.toEqual({
    kind: "rejected",
    problem: { code: "SUBMISSION_ERASED" },
  });
  expect(session.getSnapshot()).toMatchObject({
    status: "erased",
    answers: {},
    dirty: false,
    problem: { code: "SUBMISSION_ERASED" },
  });
  expect(session.abandon()).toBeNull();
  await expect(session.save()).resolves.toEqual({ kind: "blocked", reason: "erased" });
  await expect(session.finalize()).resolves.toEqual({ kind: "blocked", reason: "erased" });
  await expect(session.preview()).resolves.toEqual({ kind: "unavailable", reason: "erased" });
  expect(() => session.setAnswer("name", "Ada")).toThrow(
    expect.objectContaining({ name: "FormsError", code: "SUBMISSION_ERASED" }),
  );
  expect(submit).toHaveBeenCalledTimes(2);
  expect(preview).not.toHaveBeenCalled();
});

it("refuses to resume or rebase onto a superseded draft while preserving local edits", async () => {
  const submission = { form, ref: { id: "d", version: 1 }, status: "draft", answers: {} } as const;
  const retired = { ...submission, ref: { id: "d", version: 2 }, superseded: true } as const;
  const transport: FormTransport = {
    submit: async () => ({ kind: "rejected", problem: { code: "STALE_REVISION" } }),
  };
  const session = createFormSession({ initial: { submission }, transport });
  session.setAnswer("name", "Local");
  await session.save();
  expect(session.rebase(retired)).toEqual({ kind: "blocked", reason: "superseded" });
  expect(session.getSnapshot()).toMatchObject({ status: "conflict", answers: { name: "Local" } });
  expect(() => createFormSession({ initial: { submission: retired }, transport })).toThrow(
    expect.objectContaining({ code: "STALE_REVISION" }),
  );
});
