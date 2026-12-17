import type { ProgressStep } from "@makerkit/forms";
import { expect, it, vi } from "vite-plus/test";
import { createFormProgress } from "../src/index.ts";
import type { PreviewResult } from "../src/index.ts";

const form = { id: "form", revisionId: "revision" };

function step(id: string, complete = false): ProgressStep {
  return { id, complete, fieldIds: [], requiredFieldIds: [] };
}

function ready(steps: readonly ProgressStep[]): Extract<PreviewResult, { kind: "ready" }> {
  return {
    kind: "ready",
    progress: { form, steps, complete: false, canSave: true, draftIssues: [] },
  };
}

it("preserves the selected reachable step and recovers when a branch removes it", async () => {
  const company = step("company", true);
  const contacts = step("contacts");
  const review = step("review", true);
  const preview = vi
    .fn<() => Promise<PreviewResult>>()
    .mockResolvedValueOnce(ready([company, { ...contacts, requiredFieldIds: ["email"] }, review]))
    .mockResolvedValueOnce(ready([company, review]));
  const route = createFormProgress(
    { preview },
    { initial: ready([company, contacts, review]).progress },
  );

  expect(route.getSnapshot()).toMatchObject({ active: contacts, previous: company, next: review });
  expect(route.selectStep("unreachable")).toBe(false);
  await expect(route.refresh()).resolves.toMatchObject({ change: "view" });
  expect(route.getSnapshot().active?.id).toBe("contacts");
  await expect(route.refresh()).resolves.toMatchObject({ change: "step" });
  expect(route.getSnapshot()).toMatchObject({ active: review, previous: company });

  const correction = createFormProgress(
    { preview },
    { initial: { steps: [company, contacts] }, startAt: "first" },
  );
  expect(correction.getSnapshot().active).toBe(company);
});

it("updates validation issues without reporting a view change", async () => {
  const contacts = step("contacts");
  const issues = [{ code: "required", path: ["email"] }] as const;
  const preview = vi.fn().mockResolvedValue(ready([{ ...contacts, issues }]));
  const route = createFormProgress({ preview }, { initial: { steps: [contacts] } });

  await expect(route.refresh()).resolves.toMatchObject({ change: "none" });
  expect(route.getSnapshot().active?.issues).toEqual(issues);
});

it("debounces edits and discards a running preview after navigation or replacement", async () => {
  vi.useFakeTimers();
  try {
    const company = step("company");
    const review = step("review");
    const replacement = step("replacement");
    let reply!: (result: PreviewResult) => void;
    const response = new Promise<PreviewResult>((resolve) => {
      reply = resolve;
    });
    const preview = vi.fn(() => response);
    const route = createFormProgress(
      { preview },
      { initial: { steps: [company, review] }, debounceMs: 10 },
    );
    const superseded = route.schedule();
    const running = route.schedule();

    await expect(superseded).resolves.toEqual({ kind: "obsolete" });
    expect(preview).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    expect(preview).toHaveBeenCalledTimes(1);

    expect(route.selectStep("review")).toBe(true);
    const scheduled = route.schedule();
    route.replace({ steps: [replacement] });
    await expect(scheduled).resolves.toEqual({ kind: "obsolete" });

    reply(ready([company]));
    await expect(running).resolves.toEqual({ kind: "obsolete" });
    expect(route.getSnapshot().active).toBe(replacement);
    await vi.advanceTimersByTimeAsync(10);
    expect(preview).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
