import type { RepeatItem, SubmitRequest } from "@makerkit/forms";
import { expect, it, vi } from "vite-plus/test";
import { mergeDraft } from "../src/draft-merge.ts";
import { createFormSession } from "../src/index.ts";
import type { SubmitResult } from "../src/index.ts";

function row(id: string, values: RepeatItem["values"] = {}): RepeatItem {
  return { id, values };
}

function merge(
  base: readonly RepeatItem[],
  local: readonly RepeatItem[],
  server: readonly RepeatItem[],
  choice?: "keep-local" | "take-server",
) {
  return mergeDraft(
    { contacts: base },
    new Map([["contacts", local]]),
    { contacts: server },
    choice ? { contacts: choice } : {},
  );
}

it("merges different answers in the same nested row while keeping both independently added rows", () => {
  const alex = row("alex", { name: "Alex", email: "old@example.test" });
  const localAlex = row("alex", { name: "Alexander", email: "old@example.test" });
  const serverAlex = row("alex", { name: "Alex", email: "new@example.test" });
  const sam = row("sam", { name: "Sam" });
  const drew = row("drew", { name: "Drew" });
  const base = [row("team", { members: [alex] })];
  const local = [row("team", { members: [localAlex, sam] })];
  const server = [row("team", { members: [serverAlex, drew] })];

  const result = merge(base, local, server);
  const combined = row("alex", { name: "Alexander", email: "new@example.test" });
  const contacts = [row("team", { members: [combined, drew, sam] })];

  expect(result).toEqual({
    kind: "rebased",
    answers: { contacts },
    changes: new Map([["contacts", contacts]]),
  });
});

it("does not undo independent changes when resolving a deletion against a row edit", () => {
  const alex = row("alex", { name: "Alex" });
  const sam = row("sam", { name: "Sam", email: "old@example.test" });
  const serverSam = row("sam", { name: "Samuel", email: "old@example.test" });
  const drew = row("drew");
  const base = [alex, sam];
  const local = [row("sam", { name: "Sam", email: "new@example.test" }), drew];
  const server = [row("alex", { name: "Alexander" }), serverSam];

  expect(merge(base, local, server)).toMatchObject({
    kind: "conflict",
    fields: [{ fieldId: "contacts" }],
    conflicts: [{ kind: "row", path: ["contacts", "alex"], local: undefined }],
  });
  expect(merge(base, local, server, "take-server")).toMatchObject({
    kind: "rebased",
    answers: {
      contacts: [
        row("alex", { name: "Alexander" }),
        row("sam", { name: "Samuel", email: "new@example.test" }),
        drew,
      ],
    },
  });
});

it("combines independent reorders and asks for an ordering choice when they create a cycle", () => {
  const a = row("a");
  const b = row("b");
  const c = row("c");
  const d = row("d");
  const base = [a, b, c, d];

  expect(merge(base, [b, a, c, d], [a, b, d, c])).toMatchObject({
    kind: "rebased",
    answers: { contacts: [b, a, d, c] },
  });
  expect(merge(base, [b, a, c, d], [a, c, b, d])).toMatchObject({
    kind: "conflict",
    conflicts: [{ kind: "order", path: ["contacts"], local: ["b", "a", "c", "d"] }],
  });
  expect(merge(base, [b, a, c, d], [a, c, b, d], "keep-local")).toMatchObject({
    kind: "rebased",
    answers: { contacts: [b, a, c, d] },
  });
});

it("leaves selection arrays atomic and refuses a repeat list above the shared limit", () => {
  const selection = mergeDraft(
    { choice: ["one"] },
    new Map([["choice", ["one", "two"]]]),
    { choice: ["one", "three"] },
    {},
  );
  expect(selection.kind).toBe("conflict");

  const base = Array.from({ length: 49 }, (_, index) => row("row-" + index));
  expect(merge(base, [...base, row("local")], [...base, row("server")])).toMatchObject({
    kind: "conflict",
    conflicts: [{ kind: "limit", path: ["contacts"] }],
  });
});

it("resolves different cells of the same nested row independently and saves the merged values", async () => {
  const alex = row("alex", { email: "old@example.test", name: "Alex", note: "Before" });
  const localAlex = row("alex", { email: "my@example.test", name: "Local Alex", note: "Before" });
  const savedAlex = row("alex", {
    email: "saved@example.test",
    name: "Saved Alex",
    note: "Server-only",
  });
  const base = [row("team", { members: [alex] })];
  const local = [row("team", { members: [localAlex] })];
  const saved = [row("team", { members: [savedAlex] })];

  const original = {
    ref: { id: "submission", version: 1 },
    form: { id: "form", revisionId: "revision" },
    status: "draft",
    answers: { contacts: base },
  } as const;
  const latest = {
    ...original,
    ref: { ...original.ref, version: 2 },
    answers: { contacts: saved },
  };
  const submit = vi.fn(async (_request: SubmitRequest): Promise<SubmitResult> => ({
    kind: "committed",
    receipt: { submission: { id: "submission", version: 3 }, status: "draft", replayed: false },
  }));
  const session = createFormSession({ initial: { submission: original }, transport: { submit } });
  session.setAnswer("contacts", local);

  const conflict = session.rebase(latest);
  if (conflict.kind !== "conflict") throw new Error("Expected conflicting edits.");

  const email = ["contacts", "team", "members", "alex", "email"];
  const name = ["contacts", "team", "members", "alex", "name"];
  expect(conflict.conflicts).toEqual([
    {
      kind: "answer",
      path: email,
      base: "old@example.test",
      local: "my@example.test",
      server: "saved@example.test",
    },
    { kind: "answer", path: name, base: "Alex", local: "Local Alex", server: "Saved Alex" },
  ]);
  const before = session.getSnapshot();
  const emailChoice = { kind: "answer", path: email, choice: "keep-local" } as const;
  expect(session.rebase(latest, [emailChoice]).kind).toBe("conflict");
  expect(session.getSnapshot()).toBe(before);

  expect(
    session.rebase(latest, [emailChoice, { kind: "answer", path: name, choice: "take-server" }]),
  ).toEqual({ kind: "rebased" });
  const answer = [
    row("team", {
      members: [
        row("alex", {
          email: "my@example.test",
          name: "Saved Alex",
          note: "Server-only",
        }),
      ],
    }),
  ];
  expect(session.getSnapshot().answers.contacts).toEqual(answer);
  await session.save();
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      submission: latest.ref,
      changes: { set: { contacts: answer }, clear: [] },
    }),
  );
});
