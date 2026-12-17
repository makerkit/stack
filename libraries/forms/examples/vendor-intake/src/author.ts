import type { Condition, EditableForm, PublishedForm } from "@makerkit/forms";
import {
  applyStudioCommands,
  createAuthoringDraft,
  previewStudioDefinition,
} from "@makerkit/forms-client/authoring";
import type { SubmitFailure } from "@makerkit/forms-client";
import { earlierMatchSources, editableText, readMatch } from "./author-conditions.ts";
import type { MatchSource } from "./author-conditions.ts";
import { stepTitle } from "./fields.ts";
import { request } from "./http.ts";

const editor = document.querySelector<HTMLFormElement>("#editor")!;
const stepSelect = document.querySelector<HTMLSelectElement>("#author-step")!;
const fields = document.querySelector<HTMLUListElement>("#author-fields")!;
const fieldSelect = document.querySelector<HTMLSelectElement>("#edit-field")!;
const label = document.querySelector<HTMLInputElement>("#field-label")!;
const required = document.querySelector<HTMLInputElement>("#field-required")!;
const visibility = document.querySelector<HTMLFieldSetElement>("#field-visibility")!;
const matchGroup = document.querySelector<HTMLDivElement>("#visibility-match")!;
const sourceSelect = document.querySelector<HTMLSelectElement>("#show-when")!;
const matchSelect = document.querySelector<HTMLSelectElement>("#match-answer")!;
const publish = document.querySelector<HTMLButtonElement>("#publish")!;
const publishLayout = document.querySelector<HTMLButtonElement>("#publish-layout")!;
const status = document.querySelector<HTMLElement>("#editor-status")!;
const undoLayout = document.querySelector<HTMLButtonElement>("#undo-layout")!;
const sampleLocation = document.querySelector<HTMLSelectElement>("#plain-preview-location")!;
const previewFields = document.querySelector<HTMLUListElement>("#plain-preview-fields")!;

type PublishResult =
  | { readonly kind: "published"; readonly publication: PublishedForm }
  | { readonly kind: "rejected"; readonly problem: SubmitFailure };

async function start(): Promise<void> {
  let editable = await request<EditableForm>("/api/editor");
  let sources: readonly MatchSource[] = [];
  let layoutChanged = false;
  let publishing = false;
  let working = openWorkingCopy();
  let unsubscribe = working.subscribe(synchronize);
  undoLayout.addEventListener("click", () => {
    if (!publishing) working.undo();
  });

  function openWorkingCopy() {
    if (editable.definition.formatVersion !== 2) throw new Error("Expected a step-based form.");
    return createAuthoringDraft({
      definition: editable.definition,
      editable: editable.ref,
      published: editable.publishedRef,
    });
  }

  function synchronize(): void {
    const current = working.getSnapshot();
    editable = { ...editable, definition: current.definition };
    layoutChanged = current.dirty;
    undoLayout.disabled = !current.canUndo || publishing;
    renderFields();
  }

  async function reloadEditable(): Promise<void> {
    editable = await request<EditableForm>("/api/editor");
    unsubscribe();
    working = openWorkingCopy();
    unsubscribe = working.subscribe(synchronize);
    synchronize();
  }

  function previewDraft(): void {
    const definition = working.getSnapshot().definition;
    const preview = previewStudioDefinition(definition, {
      answers: { location: sampleLocation.value },
    });
    const page =
      preview.ok && preview.value.progress.steps.find(({ id }) => id === stepSelect.value);
    const step = selectedStep();
    const available = new Set(page ? page.fieldIds : []);
    const items = (step?.fields ?? [])
      .filter(({ id }) => available.has(id))
      .map((field) => {
        const item = document.createElement("li");
        item.textContent = field.label;
        return item;
      });
    previewFields.replaceChildren(...items);
  }

  function selectedStep() {
    if (editable.definition.formatVersion !== 2) return undefined;
    return editable.definition.steps.find((candidate) => candidate.id === stepSelect.value);
  }

  function selectedSource() {
    return sources.find((source) => source.id === sourceSelect.value);
  }

  function showAnswers(): void {
    const source = selectedSource();
    matchGroup.hidden = !source;
    matchSelect.disabled = !source;
    matchSelect.required = Boolean(source);
    matchSelect.replaceChildren(
      new Option("Choose an answer", ""),
      ...(source?.options ?? []).map((option) => new Option(option.label, String(option.value))),
    );
  }

  function sourcesFor(fieldId?: string): readonly MatchSource[] {
    if (editable.definition.formatVersion !== 2) return [];
    return earlierMatchSources(editable.definition, stepSelect.value, fieldId);
  }

  function showFieldSettings(): void {
    const field = selectedStep()?.fields.find((entry) => entry.id === fieldSelect.value);
    sources = sourcesFor(field?.id);
    visibility.hidden = sources.length === 0;
    sourceSelect.replaceChildren(
      new Option("Always", ""),
      ...sources.map((source) => new Option(source.label, source.id)),
    );
    label.value = field?.label ?? "";
    required.checked = field?.type === "text" && field.required === true;
    const match = field?.visibleWhen ? readMatch(field.visibleWhen, sources) : null;
    sourceSelect.value = match?.source.id ?? "";
    showAnswers();
    if (match) matchSelect.value = String(match.option.value);
    publish.textContent = field ? "Save field and publish" : "Add field and publish";
  }

  function renderFields(): void {
    fields.replaceChildren();
    const step = selectedStep();
    if (!step || editable.definition.formatVersion !== 2) return;

    fieldSelect.replaceChildren(
      new Option("Add a text field", ""),
      ...step.fields
        .filter((field) => editableText(field, sourcesFor(field.id)))
        .map((field) => new Option(field.label, field.id)),
    );

    const layout =
      step.layout ?? step.fields.map((field) => ({ type: "field", field: field.id }) as const);
    for (const [index, node] of layout.entries()) {
      if (node.type !== "field") continue;
      const field = step.fields.find((candidate) => candidate.id === node.field);
      if (!field) continue;

      const item = document.createElement("li");
      const description = document.createElement("div");
      const name = document.createElement("span");
      name.className = "field-list-label";
      name.textContent = field.label;
      const type = document.createElement("span");
      type.className = "field-type";
      type.textContent = field.type.replaceAll("_", " ");
      description.append(name, type);
      if (field.visibleWhen) {
        const match = readMatch(field.visibleWhen, sourcesFor(field.id));
        const detail = document.createElement("small");
        detail.textContent = match
          ? `Shown when ${match.source.label} is ${match.option.label}`
          : "Conditional visibility";
        description.append(detail);
      }
      const commands = document.createElement("div");
      commands.className = "layout-commands";
      for (const direction of [-1, 1] as const) {
        const adjacent = layout[index + direction];
        if (!adjacent || adjacent.type !== "field") continue;
        const control = document.createElement("button");
        control.type = "button";
        control.className = "secondary";
        control.textContent = direction === -1 ? "↑" : "↓";
        control.setAttribute(
          "aria-label",
          `Move ${field.label} ${direction === -1 ? "up" : "down"}`,
        );
        control.addEventListener("click", () => {
          if (publishing) return;
          const beforeIndex = direction === -1 ? index - 1 : index + 2;
          const moved = working.apply(
            [{ type: "layout.move", stepId: step.id, from: index, before: beforeIndex }],
            working.getSnapshot().workingVersion,
          );
          if (moved.kind !== "applied") return;
          status.textContent = "Layout changes are ready to publish.";
          publishLayout.focus();
        });
        commands.append(control);
      }
      item.append(description, commands);
      fields.append(item);
    }

    publishLayout.disabled = !layoutChanged || publishing;
    showFieldSettings();
    previewDraft();
  }

  if (editable.definition.formatVersion !== 2) throw new Error("Expected a step-based form.");
  stepSelect.replaceChildren(
    ...editable.definition.steps.map((step) => new Option(stepTitle(step), step.id)),
  );
  stepSelect.addEventListener("change", renderFields);
  sampleLocation.addEventListener("change", previewDraft);
  fieldSelect.addEventListener("change", showFieldSettings);
  sourceSelect.addEventListener("change", showAnswers);
  renderFields();

  async function submit(): Promise<void> {
    const step = selectedStep();
    if (!step || editable.definition.formatVersion !== 2) return;

    const existing = step.fields.find((field) => field.id === fieldSelect.value);
    if (existing && (existing.type !== "text" || !editableText(existing, sources))) return;

    const source = selectedSource();
    const match = source?.options.find((option) => String(option.value) === matchSelect.value);
    if (source && !match) {
      matchSelect.reportValidity();
      return;
    }
    const visibleWhen: Condition | undefined =
      source && match ? { field: source.id, equals: match.value } : undefined;
    const { visibleWhen: _previousRule, ...previous } = existing ?? {};
    const field = {
      ...previous,
      id: existing?.id ?? `field_${crypto.randomUUID()}`,
      label: label.value.trim(),
      type: "text" as const,
      required: required.checked,
      ...(visibleWhen && { visibleWhen }),
    };
    const edit = applyStudioCommands(editable.definition, [
      existing
        ? { type: "field.replace", target: { stepId: step.id, fieldId: existing.id }, field }
        : { type: "field.insert", into: { stepId: step.id }, field },
    ]);
    if (!edit.ok) {
      status.textContent = "Could not apply this field. Check its settings and try again.";
      return;
    }
    const definition = edit.value;
    publishing = true;
    publish.disabled = true;
    publishLayout.disabled = true;
    try {
      const result = await request<PublishResult>("/api/editor", {
        form: editable.ref,
        definition,
      });
      if (result.kind === "published") {
        await reloadEditable();
        status.textContent = "Revision published.";
      } else if (result.problem.code === "STALE_REVISION") {
        const pendingLabel = label.value;
        const pendingRequired = required.checked;
        const pendingField = fieldSelect.value;
        const pendingSource = sourceSelect.value;
        const pendingMatch = matchSelect.value;
        await reloadEditable();
        if ([...fieldSelect.options].some((option) => option.value === pendingField)) {
          fieldSelect.value = pendingField;
          showFieldSettings();
          label.value = pendingLabel;
          required.checked = pendingRequired;
          if ([...sourceSelect.options].some((option) => option.value === pendingSource)) {
            sourceSelect.value = pendingSource;
            showAnswers();
            matchSelect.value = pendingMatch;
          }
        }
        status.textContent =
          "The form changed in another tab. Review the current fields before publishing again.";
      } else {
        status.textContent = "Could not publish this field. Check its settings and try again.";
      }
    } catch {
      status.textContent = "The form service is unavailable.";
    } finally {
      publishing = false;
      publish.disabled = false;
      publishLayout.disabled = !layoutChanged;
      undoLayout.disabled = !working.getSnapshot().canUndo;
    }
  }

  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    void submit();
  });
  publishLayout.addEventListener("click", async () => {
    if (!layoutChanged || publishing) return;
    publishing = true;
    publish.disabled = true;
    publishLayout.disabled = true;
    try {
      const result = await request<PublishResult>("/api/editor", {
        form: editable.ref,
        definition: editable.definition,
      });
      if (result.kind === "published" || result.problem.code === "STALE_REVISION") {
        await reloadEditable();
        status.textContent =
          result.kind === "published"
            ? "Revision published."
            : "The form changed in another tab. Review the current layout.";
      } else {
        status.textContent = "Could not publish the layout.";
      }
    } catch {
      status.textContent = "The form service is unavailable.";
    } finally {
      publishing = false;
      publish.disabled = false;
      publishLayout.disabled = !layoutChanged;
      undoLayout.disabled = !working.getSnapshot().canUndo;
    }
  });
}

void start().catch(() => {
  publish.disabled = true;
  status.textContent = "The form editor is unavailable.";
});
