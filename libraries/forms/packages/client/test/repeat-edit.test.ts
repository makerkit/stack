import type { SubmitRequest } from "@makerkit/forms";
import { expect, it, vi } from "vite-plus/test";
import { createFormSession } from "../src/index.ts";
import type { FormSessionEvent, SubmitResult } from "../src/index.ts";

const form = { id: "form", revisionId: "revision" };
const group = ["teams", "private-team", "members"] as const;
const submission = {
  form,
  ref: { id: "draft", version: 1 },
  status: "draft",
  answers: { teams: [{ id: "private-team", values: { name: "Operations" } }] },
} as const;

it("edits nested repeat rows, preserves in-flight changes, and emits authored group IDs", async () => {
  const submit = vi.fn<(request: SubmitRequest) => Promise<SubmitResult>>();
  submit.mockResolvedValueOnce({
    kind: "committed",
    receipt: { submission: { id: "draft", version: 2 }, status: "draft", replayed: false },
  });
  const session = createFormSession({ initial: { submission }, transport: { submit } });
  const repeatEvents: Extract<FormSessionEvent, { type: "repeat_edited" }>[] = [];
  session.subscribeEvents((event) => {
    if (event.type === "repeat_edited") repeatEvents.push(event);
  });

  session.editRepeat(group, {
    op: "append",
    item: { id: "private-alex", values: { name: "Alex", email: "private@example.test" } },
  });
  session.editRepeat(group, { op: "append", item: { id: "private-sam", values: { name: "Sam" } } });
  session.editRepeat(group, { op: "reorder", itemIds: ["private-sam", "private-alex"] });
  session.editRepeat(group, { op: "update", itemId: "private-alex", clear: ["email"] });

  const save = session.save();
  session.editRepeat(group, { op: "remove", itemId: "private-sam" });
  await expect(save).resolves.toMatchObject({ kind: "committed" });

  const alex = { id: "private-alex", values: { name: "Alex" } };
  const sam = { id: "private-sam", values: { name: "Sam" } };
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      changes: {
        set: {
          teams: [{ id: "private-team", values: { name: "Operations", members: [sam, alex] } }],
        },
        clear: [],
      },
    }),
  );
  expect(session.getSnapshot()).toMatchObject({
    dirty: true,
    answers: { teams: [{ id: "private-team", values: { name: "Operations", members: [alex] } }] },
  });
  expect(repeatEvents).toEqual(
    ["append", "append", "reorder", "update", "remove"].map((action) => ({
      type: "repeat_edited",
      groupIds: ["teams", "members"],
      action,
      form,
      occurredAt: expect.any(Number),
    })),
  );
  expect(Object.isFrozen(repeatEvents[0]?.groupIds)).toBe(true);
});

it("leaves the draft unchanged after invalid row operations", async () => {
  const session = createFormSession({
    initial: { submission },
    transport: { submit: vi.fn() },
  });
  const events: FormSessionEvent[] = [];
  session.subscribeEvents((event) => {
    events.push(event);
  });
  const item = { id: "private-alex", values: { name: "Alex" } };
  session.editRepeat(group, { op: "append", item });
  const before = session.getSnapshot();

  expect(() => session.editRepeat(group, { op: "append", item })).toThrow(RangeError);
  expect(() => session.editRepeat(group, { op: "reorder", itemIds: ["missing"] })).toThrow(
    RangeError,
  );
  expect(() => session.editRepeat(["teams", "missing", "members"], { op: "append", item })).toThrow(
    RangeError,
  );
  expect(session.getSnapshot()).toBe(before);
  await Promise.resolve();

  expect(events.slice(1)).toEqual(
    ["append", "reorder", "append"].map((action) => ({
      type: "repeat_edit_blocked",
      reason: "invalid_edit",
      groupIds: ["teams", "members"],
      action,
      form,
      occurredAt: expect.any(Number),
    })),
  );
});
