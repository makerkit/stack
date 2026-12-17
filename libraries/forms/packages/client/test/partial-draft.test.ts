import { expect, it } from "vite-plus/test";
import type { SubmitRequest } from "@makerkit/forms";
import { createFormSession, startFormAutosave } from "../src/index.ts";
import type { FormTransport } from "../src/index.ts";

const form = { id: "f", revisionId: "v1" };
const publication = {
  ref: form,
  definition: {
    formatVersion: 2,
    steps: [
      {
        id: "intake",
        fields: [
          { id: "company", label: "Company", type: "text" },
          { id: "email", label: "Email", type: "email" },
          {
            id: "contact",
            label: "Contact",
            type: "text",
            visibleWhen: { op: "present", field: "email" },
          },
          {
            id: "people",
            type: "repeat",
            label: "People",
            maxItems: 4,
            fields: [{ id: "email", label: "Email", type: "email" }],
          },
        ],
      },
    ],
  },
} as const;

function setup(submit?: FormTransport["submit"]) {
  const requests: SubmitRequest[] = [];
  const session = createFormSession({
    initial: { form },
    publication,
    draftMode: "partial",
    transport: {
      async submit(request) {
        requests.push(request);
        if (submit) return submit(request);
        return {
          kind: "committed",
          receipt: {
            submission: { id: "d", version: requests.length },
            status: request.intent === "save" ? "draft" : "finalized",
            replayed: false,
          },
        };
      },
    },
  });
  return { session, requests };
}

it("saves independent changes and holds incomplete fields and dependents until corrected", async () => {
  const { session, requests } = setup();
  const autosave = startFormAutosave(session);
  try {
    session.setAnswer("company", "Acme");
    session.setAnswer("email", "alex@");
    session.setAnswer("contact", "Alex");
    expect(await autosave.flush()).toMatchObject({ kind: "committed" });
    expect(requests[0]?.answers).toEqual({ company: "Acme" });
    expect(session.getSnapshot()).toMatchObject({
      dirty: true,
      answers: { email: "alex@" },
      draftState: "partially_saved",
      draftIssues: [{ code: "invalid_format", path: ["email"] }],
    });
    expect(await autosave.flush()).toBeNull();
    expect(await session.finalize()).toEqual({ kind: "blocked", reason: "incomplete_edits" });
    expect(await session.captureCheckpoint("intake")).toEqual({
      kind: "blocked",
      reason: "incomplete_edits",
    });
    session.setAnswer("email", "alex@example.test");
    await session.finalize();
    expect(requests[1]?.changes?.set).toEqual({ email: "alex@example.test", contact: "Alex" });
    expect(session.getSnapshot().status).toBe("finalized");
  } finally {
    autosave.stop();
  }
});

it("holds the whole repeat and keeps issues attached to stable row IDs", async () => {
  const { session, requests } = setup();
  session.editRepeat(["people"], { op: "append", item: { id: "p1", values: { email: "a@" } } });
  session.editRepeat(["people"], { op: "append", item: { id: "p2", values: {} } });
  session.editRepeat(["people"], { op: "reorder", itemIds: ["p2", "p1"] });
  session.setAnswer("company", "First");
  await session.save();
  expect(requests[0]?.answers).toEqual({ company: "First" });
  expect(session.getSnapshot().draftIssues).toEqual([
    { code: "invalid_format", path: ["people", "p1", "email"] },
  ]);
  session.setEditingValue(["people", "p1", "email"], "alex@example.com");
  await session.save();
  expect(requests[1]?.changes?.set?.people).toEqual([
    { id: "p2", values: {} },
    { id: "p1", values: { email: "alex@example.com" } },
  ]);
});

it("keeps the original retry after correction, then detects another tab's overlapping edit", async () => {
  let first = true;
  const { session, requests } = setup(async () => {
    if (first) {
      first = false;
      throw new Error("Lost acknowledgement");
    }
    return {
      kind: "committed",
      receipt: { status: "draft", replayed: true, submission: { id: "d", version: 1 } },
    };
  });
  session.setAnswer("company", "Acme");
  session.setEditingValue(["email"], "alex@");
  expect((await session.save()).kind).toBe("uncertain");
  session.setAnswer("email", "alex@example.com");
  session.setOnline(false);
  expect(await session.retry()).toEqual({ kind: "blocked", reason: "offline" });
  session.setOnline(true);
  await session.retry();
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[1]?.answers).toEqual({ company: "Acme" });
  const latest = {
    ref: { id: "d", version: 2 },
    form,
    status: "draft",
    answers: { company: "Acme", email: "other@example.com" },
  } as const;
  expect(session.rebase(latest).kind).toBe("conflict");
  expect(session.rebase(latest, { email: "keep-local" }).kind).toBe("rebased");
  expect(session.getSnapshot().answers.email).toBe("alex@example.com");
});

it("never silently submits a previously saved email during an unfinished edit", async () => {
  const { session, requests } = setup();
  session.setAnswer("email", "first@example.com");
  await session.save();
  session.setEditingValue(["email"], "second@");
  session.setAnswer("company", "Acme");
  await session.save();
  expect(requests[1]?.changes?.set).toEqual({ company: "Acme" });
  expect((await session.finalize()).kind).toBe("blocked");
  const latest = {
    ref: { id: "d", version: 3 },
    form,
    status: "draft",
    answers: { company: "Updated", email: "first@example.com" },
  } as const;
  expect(session.rebase(latest).kind).toBe("rebased");
  expect(session.getSnapshot().answers).toEqual({ company: "Updated", email: "second@" });
  session.clearAnswer("email");
  await session.save();
  expect(requests[2]?.changes?.clear).toEqual(["email"]);
});
