import {
  defineForm,
  moveDefinitionField,
  removeDefinitionNode,
  validateDefinition,
} from "@makerkit/forms-core";
import type { FlowDefinition, Step } from "@makerkit/forms-core";
import { describe, expect, it, vi } from "vite-plus/test";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { applyFormsUpdate, createYjsFormDraft } from "../src/index.ts";
import type { YjsFormDraft, YjsFormDraftSnapshot } from "../src/index.ts";

const definition = defineForm({
  formatVersion: 2,
  context: [{ id: "source", type: "text", label: "Source", defaultValue: "test" }],
  outcomes: [{ id: "done", label: "Done" }],
  defaultOutcome: "done",
  steps: [
    {
      id: "contact",
      fields: [
        { id: "name", type: "text", label: "Name" },
        { id: "email", type: "email", label: "Email" },
        {
          id: "contacts",
          type: "repeat",
          label: "Contacts",
          maxItems: 2,
          fields: [{ id: "personal", type: "email", label: "Personal" }],
        },
      ],
    },
    {
      id: "more",
      fields: [{ id: "notes", type: "text", label: "Notes" }],
    },
  ],
});

function requireFlow(snapshot: YjsFormDraftSnapshot): FlowDefinition {
  if (snapshot.kind !== "ready" || snapshot.definition.formatVersion !== 2) {
    throw new Error("Expected a valid step-based draft.");
  }
  return snapshot.definition;
}

function editFields(draft: YjsFormDraft, change: (fields: Step["fields"]) => Step["fields"]) {
  const result = draft.updateDefinition((snapshot) => {
    const form = requireFlow(snapshot);
    const steps = form.steps.map((step) => {
      if (step.id === "contact") return { ...step, fields: change(step.fields) };
      return step;
    });
    return { ...form, steps };
  });
  expect(result.ok).toBe(true);
}

function peers(seed: unknown = definition) {
  const left = new Doc();
  const right = new Doc();
  const author = createYjsFormDraft(left);
  const peer = createYjsFormDraft(right);
  expect(author.initialize(seed).ok).toBe(true);
  applyUpdate(right, encodeStateAsUpdate(left));
  return { left, right, author, peer };
}

function sync(left: Doc, right: Doc) {
  const fromLeft = encodeStateAsUpdate(left, encodeStateVector(right));
  const fromRight = encodeStateAsUpdate(right, encodeStateVector(left));
  applyUpdate(left, fromRight);
  applyUpdate(right, fromLeft);
}

it("round-trips an authored definition, observes remote edits once and merges changes to one field", () => {
  const { left, right, author, peer } = peers();
  const checked = validateDefinition(definition);
  if (!checked.ok) throw new Error("Expected the fixture to validate.");
  expect(author.getSnapshot()).toEqual({ kind: "ready", definition: checked.value });
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());

  editFields(author, (fields) =>
    fields.map((field) => (field.id === "name" ? { ...field, label: "Full name" } : field)),
  );
  editFields(peer, (fields) =>
    fields.map((field) => (field.id === "name" ? { ...field, required: true } : field)),
  );

  const notified = vi.fn();
  const unsubscribe = author.subscribe(notified);
  sync(left, right);
  expect(notified).toHaveBeenCalledOnce();
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
  expect(requireFlow(author.getSnapshot()).steps[0]?.fields[0]).toMatchObject({
    id: "name",
    label: "Full name",
    required: true,
  });

  unsubscribe();
  editFields(author, (fields) => fields.filter(({ id }) => id !== "email"));
  expect(notified).toHaveBeenCalledOnce();
});

it("keeps the same field when one author moves it and another changes its label", () => {
  const { left, right, author, peer } = peers();
  const moved = author.updateDefinition((snapshot) => {
    const result = moveDefinitionField(requireFlow(snapshot), {
      fieldId: "email",
      toStepId: "more",
    });
    if (!result.ok) throw new Error("Expected the move to validate.");
    return result.value;
  });
  expect(moved.ok).toBe(true);
  editFields(peer, (fields) =>
    fields.map((field) => (field.id === "email" ? { ...field, label: "Work email" } : field)),
  );
  sync(left, right);

  expect(requireFlow(author.getSnapshot()).steps[1]?.fields).toMatchObject([
    { id: "notes" },
    { id: "email", label: "Work email" },
  ]);
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
});

it("detects a dangling rule after concurrent deletion and allows both peers to see its repair", () => {
  const { left, right, author, peer } = peers();
  const removed = author.updateDefinition((snapshot) => {
    const result = removeDefinitionNode(requireFlow(snapshot), ["steps", "0", "fields", "0"]);
    if (!result.ok || result.value.kind !== "removed")
      throw new Error("Expected the name to be removable.");
    return result.value.definition;
  });
  expect(removed.ok).toBe(true);
  editFields(peer, (fields) =>
    fields.map((field) =>
      field.id === "email" ? { ...field, visibleWhen: { op: "present", field: "name" } } : field,
    ),
  );

  sync(left, right);
  const conflicted = author.getSnapshot();
  expect(conflicted).toMatchObject({
    kind: "invalid",
    issues: [{ path: ["steps", "0", "fields", "0", "visibleWhen"] }],
  });
  expect(peer.getSnapshot()).toEqual(conflicted);

  expect(author.updateDefinition(() => definition).ok).toBe(true);
  sync(left, right);
  expect(peer.getSnapshot().kind).toBe("ready");
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
});

it("converges concurrent insertions without dropping either field", () => {
  const { left, right, author, peer } = peers();
  editFields(author, (fields) => [
    ...fields,
    { id: "businessEmail", type: "email", label: "Business email" },
  ]);
  editFields(peer, (fields) => [...fields, { id: "workPhone", type: "text", label: "Work phone" }]);
  sync(left, right);

  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
  expect(requireFlow(author.getSnapshot()).steps[0]?.fields.map(({ id }) => id)).toEqual([
    "name",
    "email",
    "contacts",
    "businessEmail",
    "workPhone",
  ]);
});

it("preserves concurrent fields with the same authored ID for conflict repair", () => {
  const { left, right, author, peer } = peers();
  editFields(author, (fields) => [...fields, { id: "question", type: "text", label: "Company" }]);
  editFields(peer, (fields) => [...fields, { id: "question", type: "email", label: "Work email" }]);
  sync(left, right);

  const snapshot = author.getSnapshot();
  expect(snapshot).toMatchObject({
    kind: "invalid",
    issues: expect.arrayContaining([expect.objectContaining({ code: "duplicate" })]),
  });
  expect(peer.getSnapshot()).toEqual(snapshot);
  if (snapshot.kind !== "invalid") throw new Error("Expected an authored ID conflict.");

  const projected = snapshot.definition as FlowDefinition;
  expect(projected.steps[0]?.fields).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "question", type: "text", label: "Company" }),
      expect.objectContaining({ id: "question", type: "email", label: "Work email" }),
    ]),
  );
  for (const editor of [author, peer])
    expect(
      editor.updateDefinition(() => ({
        ...projected,
        steps: projected.steps.map((step) => ({
          ...step,
          fields: step.fields.map((field) =>
            field.id === "question" && field.type === "email"
              ? { ...field, id: "workEmail" }
              : field,
          ),
        })),
      })).ok,
    ).toBe(true);
  sync(left, right);
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
  expect(requireFlow(peer.getSnapshot()).steps[0]?.fields).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: "question", label: "Company" }),
      expect.objectContaining({ id: "workEmail", label: "Work email" }),
    ]),
  );
});

it("merges a rename, its reference updates, and an independent edit to the same field", () => {
  const seed = {
    ...definition,
    steps: [
      {
        ...definition.steps[0],
        fields: definition.steps[0].fields.map((field) => {
          if (field.id !== "email") return field;
          return { ...field, visibleWhen: { op: "present", field: "name" } };
        }),
      },
      definition.steps[1],
    ],
  };
  const { left, right, author, peer } = peers(seed);
  const renamed = author.renameId(["steps", "0", "fields", "0"], "legalName");
  expect(renamed).toMatchObject({
    ok: true,
    value: {
      changedPaths: [
        ["steps", "0", "fields", "0", "id"],
        ["steps", "0", "fields", "1", "visibleWhen", "field"],
      ],
    },
  });

  editFields(peer, (fields) =>
    fields.map((field) => (field.id === "name" ? { ...field, label: "Legal name" } : field)),
  );
  sync(left, right);

  const merged = requireFlow(author.getSnapshot());
  expect(merged.steps[0]?.fields).toMatchObject([
    { id: "legalName", label: "Legal name" },
    { id: "email", visibleWhen: { field: "legalName" } },
    { id: "contacts" },
  ]);
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());

  const restarted = new Doc();
  applyUpdate(restarted, encodeStateAsUpdate(left));
  const next = createYjsFormDraft(restarted);
  editFields(next, (fields) => [...fields, { id: "name", type: "text", label: "New name field" }]);
  editFields(next, (fields) =>
    fields.map((field) => (field.id === "legalName" ? { ...field, required: true } : field)),
  );
  expect(requireFlow(next.getSnapshot()).steps[0]?.fields).toMatchObject([
    { id: "legalName", label: "Legal name", required: true },
    { id: "email", visibleWhen: { field: "legalName" } },
    { id: "contacts" },
    { id: "name", label: "New name field" },
  ]);
  restarted.destroy();
});

it("preserves nested child identity when another editor renames its repeat group", () => {
  const { left, right, author, peer } = peers();
  const renamed = author.renameId(["steps", "0", "fields", "2"], "people");
  expect(renamed.ok).toBe(true);

  editFields(peer, (fields) =>
    fields.map((field) => {
      if (field.type !== "repeat") return field;
      return {
        ...field,
        fields: field.fields.map((child) => ({ ...child, label: "Personal email" })),
      };
    }),
  );
  sync(left, right);

  expect(requireFlow(author.getSnapshot()).steps[0]?.fields[2]).toMatchObject({
    id: "people",
    fields: [{ id: "personal", label: "Personal email" }],
  });
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
});

describe("applyFormsUpdate", () => {
  function seededRoom() {
    const room = new Doc();
    createYjsFormDraft(room).initialize({
      formatVersion: 1,
      fields: [{ id: "name", label: "Name", type: "text" }],
    });
    return encodeStateAsUpdate(room);
  }

  it("refuses a preview client's edit to the old map instead of accepting an invisible change", () => {
    const stored = seededRoom();
    const oldClient = new Doc();
    applyUpdate(oldClient, stored);
    const before = encodeStateVector(oldClient);
    oldClient.getMap("makerkit.forms.definition.v1").set("root", "edited by old client");
    const update = encodeStateAsUpdate(oldClient, before);

    const candidate = new Doc();
    applyUpdate(candidate, stored);
    expect(applyFormsUpdate(candidate, update)).toEqual({ status: "preview_map" });
  });

  it("refuses an update that cannot integrate yet instead of storing a hidden preview edit", () => {
    const oldClient = new Doc();
    const previewMap = oldClient.getMap("makerkit.forms.definition.v1");
    previewMap.set("a", 1);
    const before = encodeStateVector(oldClient);
    previewMap.set("b", 2);
    // Depends on the first edit, which the room never received.
    const gap = encodeStateAsUpdate(oldClient, before);

    const candidate = new Doc();
    applyUpdate(candidate, seededRoom());
    expect(applyFormsUpdate(candidate, gap)).toEqual({ status: "incomplete" });
  });

  it("refuses a deletion of items the document does not have", () => {
    const other = new Doc();
    other.getText("notes").insert(0, "draft");
    const before = encodeStateVector(other);
    other.getText("notes").delete(0, 5);
    const deletion = encodeStateAsUpdate(other, before);

    const candidate = new Doc();
    applyUpdate(candidate, seededRoom());
    expect(applyFormsUpdate(candidate, deletion)).toEqual({ status: "incomplete" });
  });

  it("judges only what the update itself leaves pending", () => {
    const behind = new Doc();
    const notes = behind.getText("notes");
    notes.insert(0, "a");
    const before = encodeStateVector(behind);
    notes.insert(1, "b");
    const gap = encodeStateAsUpdate(behind, before);

    // A host document that already holds pending state from elsewhere.
    const stored = seededRoom();
    const candidate = new Doc();
    applyUpdate(candidate, stored);
    applyUpdate(candidate, gap);
    expect(candidate.store.pendingStructs).not.toBeNull();

    const editor = new Doc();
    applyUpdate(editor, stored);
    const editorBefore = encodeStateVector(editor);
    editor.getText("summary").insert(0, "complete");
    expect(applyFormsUpdate(candidate, encodeStateAsUpdate(editor, editorBefore))).toEqual({
      status: "applied",
    });
    expect(applyFormsUpdate(candidate, gap)).toEqual({ status: "incomplete" });
    // The missing change lets both integrate.
    expect(applyFormsUpdate(candidate, encodeStateAsUpdate(behind))).toEqual({ status: "applied" });
    expect(candidate.getText("notes").toJSON()).toBe("ab");
  });

  it("applies an edit to the Forms definition", () => {
    const stored = seededRoom();
    const editor = new Doc();
    applyUpdate(editor, stored);
    const before = encodeStateVector(editor);
    createYjsFormDraft(editor).updateDefinition(() => ({
      formatVersion: 1,
      fields: [{ id: "name", label: "Full name", type: "text" }],
    }));
    const update = encodeStateAsUpdate(editor, before);

    const candidate = new Doc();
    applyUpdate(candidate, stored);
    expect(applyFormsUpdate(candidate, update)).toEqual({ status: "applied" });

    // Application-owned shared types in the same document stay allowed.
    const notes = new Doc();
    notes.getText("notes").insert(0, "reviewed");
    expect(applyFormsUpdate(candidate, encodeStateAsUpdate(notes))).toEqual({ status: "applied" });
    expect(createYjsFormDraft(candidate).getSnapshot()).toMatchObject({
      kind: "ready",
      definition: { fields: [{ label: "Full name" }] },
    });
  });
});

it("keeps a move into a concurrently removed step visible for repair after sync and reload", () => {
  const { left, right, author, peer } = peers();
  const late = new Doc();
  applyUpdate(late, encodeStateAsUpdate(left));
  editFields(createYjsFormDraft(late), (fields) =>
    fields.map((field) =>
      field.type === "repeat"
        ? {
            ...field,
            required: true,
            fields: field.fields.map((child) => ({ ...child, label: "Late change" })),
          }
        : field,
    ),
  );
  expect(
    author.updateDefinition((snapshot) => {
      const moved = moveDefinitionField(requireFlow(snapshot), {
        fieldId: "contacts",
        toStepId: "more",
      });
      if (!moved.ok) throw new Error("Move failed");
      return moved.value;
    }).ok,
  ).toBe(true);
  expect(
    peer.updateDefinition((snapshot) => {
      const form = requireFlow(snapshot);
      return { ...form, steps: form.steps.slice(0, 1) };
    }).ok,
  ).toBe(true);
  sync(left, right);
  const restored = new Doc();
  applyUpdate(restored, encodeStateAsUpdate(left));
  const snapshot = author.getSnapshot();
  expect(snapshot).toMatchObject({
    kind: "invalid",
    definition: {
      unplaced: [{ collection: "fields", node: { id: "contacts", fields: [{ id: "personal" }] } }],
    },
    issues: [{ path: ["unplaced"] }],
  });
  expect(peer.getSnapshot()).toEqual(snapshot);
  expect(createYjsFormDraft(restored).getSnapshot()).toEqual(snapshot);
  if (snapshot.kind !== "invalid") throw new Error("Expected a repairable conflict");
  expect(author.updateDefinition(() => snapshot.definition).ok).toBe(false);
  expect(author.getSnapshot()).toEqual(snapshot);
  expect(
    author.updateDefinition(() => ({ ...definition, steps: definition.steps.slice(0, 1) })).ok,
  ).toBe(true);
  sync(left, right);
  expect(requireFlow(peer.getSnapshot()).steps[0]?.fields.at(-1)?.id).toBe("contacts");
  sync(left, late);
  expect(requireFlow(author.getSnapshot()).steps[0]?.fields.at(-1)).toMatchObject({
    id: "contacts",
    required: true,
    fields: [{ label: "Late change" }],
  });
});

it("retains distinct descendants when both peers repair the same duplicate group", () => {
  const { left, right, author, peer } = peers();
  function add(editor: YjsFormDraft, child: string) {
    editFields(editor, (fields) => [
      ...fields,
      {
        id: "group",
        type: "repeat",
        label: child,
        maxItems: 2,
        fields: [{ type: "text", label: child, id: child }],
      },
    ]);
  }
  add(author, "textA");
  add(peer, "textB");
  const late = new Doc();
  applyUpdate(late, encodeStateAsUpdate(right));
  editFields(createYjsFormDraft(late), (fields) =>
    fields.map((field) =>
      field.type === "repeat" && field.id === "group"
        ? { ...field, fields: field.fields.map((child) => ({ ...child, label: "Edited B" })) }
        : field,
    ),
  );
  sync(left, right);
  for (const editor of [author, peer]) {
    expect(
      editor.updateDefinition((snapshot) => {
        if (snapshot.kind !== "invalid") throw new Error("Missing duplicate");
        const flow = snapshot.definition as FlowDefinition;
        return {
          ...flow,
          steps: flow.steps.map((step) => ({
            ...step,
            fields: step.fields.map((field) =>
              field.label === "textB" ? { ...field, id: "repaired" } : field,
            ),
          })),
        };
      }).ok,
    ).toBe(true);
  }
  sync(left, right);
  sync(left, late);
  sync(left, right);
  expect(
    requireFlow(author.getSnapshot()).steps[0]?.fields.find((field) => field.id === "repaired"),
  ).toMatchObject({ fields: [{ id: "textB", label: "Edited B" }] });
  expect(peer.getSnapshot()).toEqual(author.getSnapshot());
});
