import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type { FormSessionEvent, SubmitResult } from "../src/index.ts";

const form = { id: "form", revisionId: "revision" };
const response = { id: "private-submission", version: 1 };

it("reports browser activity and replay outcomes without sending answer or submission data", async () => {
  const submit = vi.fn<() => Promise<SubmitResult>>();
  submit.mockRejectedValueOnce(new Error("Connection dropped"));
  submit.mockResolvedValueOnce({
    kind: "committed",
    receipt: { submission: response, status: "draft", replayed: true },
  });

  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId: () => "private-command",
  });
  const events: FormSessionEvent[] = [];
  session.subscribeEvents((event) => {
    events.push(event);
  });

  session.recordImpression();
  session.recordStepView("contact");
  session.setAnswer("workEmail", "private@example.test");
  await session.preview();

  await expect(session.save()).resolves.toEqual({ kind: "uncertain" });
  await expect(session.save()).resolves.toEqual({ kind: "blocked", reason: "requires_retry" });
  await expect(session.retry()).resolves.toMatchObject({ kind: "committed" });

  expect(events).toEqual(
    [
      { type: "impression" },
      { type: "step_viewed", stepId: "contact" },
      { type: "answer_edited", fieldId: "workEmail", action: "set" },
      { type: "preview_requested" },
      { type: "preview_finished", outcome: "unavailable" },
      { type: "write_requested", action: "save" },
      { type: "write_started", intent: "save", retry: false },
      { type: "write_finished", intent: "save", outcome: "uncertain" },
      { type: "write_requested", action: "save" },
      { type: "write_blocked", action: "save", reason: "requires_retry" },
      { type: "write_requested", action: "retry" },
      { type: "write_started", intent: "save", retry: true },
      { type: "write_finished", intent: "save", outcome: "committed", replayed: true },
    ].map((detail) => ({ ...detail, form, occurredAt: expect.any(Number) })),
  );
});

it("isolates event listeners and distinguishes coalesced callers from a single write", async () => {
  const submit = vi.fn<() => Promise<SubmitResult>>().mockResolvedValue({
    kind: "committed",
    receipt: { submission: response, status: "draft", replayed: false },
  });
  const session = createFormSession({
    initial: { form },
    transport: { submit },
    requestId: () => "key",
  });
  session.subscribeEvents(() => {
    throw new Error("Synchronous analytics failure");
  });
  session.subscribeEvents(async () => {
    throw new Error("Asynchronous analytics failure");
  });

  const canceled = vi.fn();
  const unsubscribe = session.subscribeEvents(canceled);
  session.recordImpression();
  unsubscribe();

  const seen = vi.fn();
  session.subscribeEvents(seen);
  session.clearAnswer("note");
  const first = session.save();
  expect(session.save()).toBe(first);
  await expect(first).resolves.toMatchObject({ kind: "committed" });

  expect(canceled).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(seen.mock.calls.map(([event]) => event.type)).toEqual([
    "answer_edited",
    "write_requested",
    "write_started",
    "write_requested",
    "write_finished",
  ]);
});
