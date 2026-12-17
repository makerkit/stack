import { useRef, useState, useSyncExternalStore } from "react";
import type { DragEvent } from "react";
import { createRoot } from "react-dom/client";
import type {
  Definition,
  DefinitionChange,
  EditableForm,
  EditableRef,
  FlowDefinition,
  FlowField,
  PublishedForm,
  RevisionPage,
  Step,
} from "@makerkit/forms";
import {
  compareDefinitions,
  createAuthoringDraft,
  createStudioScenarios,
  inspectStudioFallthroughChanges,
  inspectStudioFieldRemoval,
  planStudioPlacement,
  prepareStudioPublication,
  studioFieldsAt,
  studioLayoutOf,
} from "@makerkit/forms-client/authoring";
import type {
  AuthoringCandidate,
  AuthoringDraft,
  AuthoringRemote,
  StudioCommand,
  StudioFieldAddress,
  StudioCutover,
  StudioFieldScope,
  StudioPlacement,
  StudioPlacementSource,
  StudioReference,
} from "@makerkit/forms-client/authoring";
import { stepTitle } from "./fields.ts";
import { request } from "./http.ts";
import { StudioFieldSettings } from "./studio-field-settings.tsx";
import { StudioFieldList } from "./studio-field-list.tsx";
import { StudioPageSettings } from "./studio-page-settings.tsx";
import { StudioRoutes } from "./studio-routes.tsx";
import { sampleStudioAnswers, StudioPreview } from "./studio-preview.tsx";

interface StudioData {
  readonly editable: EditableForm | null;
  readonly live: PublishedForm | null;
  readonly history: RevisionPage;
}

type DraftData = StudioData & {
  readonly editable: EditableForm & { readonly definition: FlowDefinition };
};
type Result =
  | { readonly kind: "saved"; readonly editable: EditableRef }
  | { readonly kind: "published"; readonly publication: PublishedForm }
  | { readonly kind: "restored" }
  | { readonly kind: "rejected"; readonly problem: { readonly code: string } };

interface PublishPlan {
  readonly candidate: AuthoringCandidate;
  readonly baseline: Definition | null;
  readonly publicationId: string;
  readonly cutover: StudioCutover;
}

const cutovers: Readonly<
  Record<StudioCutover, { readonly label: string; readonly description: string }>
> = {
  "finish-drafts": {
    label: "Let existing drafts finish",
    description: "New applications use this revision. Existing drafts keep their current revision.",
  },
  "keep-open": {
    label: "Keep the previous revision open",
    description:
      "The previous revision still accepts new applications and existing drafts through its direct entry points.",
  },
  "close-previous": {
    label: "Close the previous revision",
    description:
      "Existing drafts on the previous revision can no longer be submitted. Earlier revisions keep their current settings.",
  },
  "close-all-earlier": {
    label: "Close all earlier revisions",
    description: "Existing drafts on every earlier revision can no longer be submitted.",
  },
};

type Mode = "edit" | "routes" | "preview" | "review" | "history" | "conflict";

const palette = [
  { kind: "text", label: "Text" },
  { kind: "email", label: "Email" },
  { kind: "number", label: "Number" },
  { kind: "date", label: "Date" },
  { kind: "time", label: "Time" },
  { kind: "url", label: "Link" },
  { kind: "boolean", label: "Yes / no" },
  { kind: "choice", label: "Single choice" },
  { kind: "multi_choice", label: "Multiple choice" },
  { kind: "attachment", label: "Attachment" },
  { kind: "repeat", label: "Repeat group" },
] as const;

function newField(kind: (typeof palette)[number]["kind"], label: string): FlowField {
  const id = `field-${crypto.randomUUID()}`;
  if (kind === "choice" || kind === "multi_choice")
    return {
      id,
      type: kind,
      label,
      options: [
        { id: "option1", label: "Option 1" },
        { id: "option2", label: "Option 2" },
      ],
    };
  if (kind === "attachment") return { id, type: kind, label, maxFiles: 1 };
  if (kind === "repeat") {
    return {
      id,
      type: kind,
      label,
      maxItems: 2,
      fields: [{ id: "detail", type: "text", label: "Detail" }],
    };
  }
  return { id, type: kind, label };
}

function Studio({ initial }: { readonly initial: DraftData }) {
  const [draft, setDraft] = useState(() => startDraft(initial));
  const snapshot = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [scenarios] = useState(() =>
    createStudioScenarios({
      definition: initial.editable.definition,
      createAnswers: sampleStudioAnswers,
    }),
  );
  const [live, setLive] = useState(initial.live);
  const [history, setHistory] = useState(initial.history.items);
  const [page, setPage] = useState(snapshot.definition.steps[0]?.id ?? "");
  const [selected, setSelected] = useState<StudioFieldAddress | null>(null);
  const [mode, setMode] = useState<Mode>("edit");
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<PublishPlan | null>(null);
  const [unverifiedSave, setUnverifiedSave] = useState<AuthoringCandidate | null>(null);
  const [publicationUncertain, setPublicationUncertain] = useState(false);
  const [status, setStatus] = useState("");
  const [remote, setRemote] = useState<DraftData | null>(null);
  const [references, setReferences] = useState<readonly StudioReference[]>([]);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ source: StudioPlacementSource; version: number } | null>(null);
  const [inspectorGeneration, resetInspector] = useState(0);
  const step =
    snapshot.definition.steps.find(({ id }) => id === page) ?? snapshot.definition.steps[0];
  if (!step) return <p role="alert">The form has no pages.</p>;

  const target = selected?.stepId === step.id ? selected : null;
  const field = target
    ? studioFieldsAt(snapshot.definition, target).find(({ id }) => id === target.fieldId)
    : undefined;
  const scope = insertionScope(step, target, field);

  function proceed(): boolean {
    if (!pending && !plan && !remote) return true;
    setStatus(
      pending
        ? "Apply or discard the current settings before leaving."
        : "Resolve the pending review before editing.",
    );
    return false;
  }

  function apply(commands: readonly StudioCommand[]): boolean {
    const first = commands[0];
    if (commands.length === 1 && first?.type === "field.remove") {
      const blocking = inspectStudioFieldRemoval(snapshot.definition, first.target);
      if (blocking.length) {
        setStatus("This field is used by other settings.");
        setReferences(blocking);
        return false;
      }
    }

    setReferences([]);
    const result = draft.apply(commands, snapshot.workingVersion);
    if (result.kind === "invalid") {
      setStatus(
        result.issues
          .map(({ code, path }) => `${code.replaceAll("_", " ")} at ${path.join(" / ")}`)
          .join(". "),
      );
      return false;
    }
    if (result.kind === "stale") {
      setStatus("The working copy changed. Try the edit again.");
      return false;
    }
    if (result.kind === "applied") synchronizeScenarios();
    const renamed = commands.find((command) => command.type === "field.rename");
    if (renamed) setSelected({ ...renamed.target, fieldId: renamed.id });
    setStatus("");
    setPending(false);
    return true;
  }

  function synchronizeScenarios(): void {
    const current = draft.getSnapshot();
    scenarios.updateDefinition(current.definition, current.identityChanges);
  }

  function movePage(direction: -1 | 1): void {
    if (!step || !proceed()) return;
    const pages = snapshot.definition.steps;
    const index = pages.findIndex(({ id }) => id === step.id);
    if (!pages[index + direction]) return;
    const before = pages[index + (direction === 1 ? 2 : -1)]?.id;
    apply([{ type: "step.move", stepId: step.id, ...(before && { before }) }]);
  }

  function place(source: StudioPlacementSource, target: StudioPlacement): void {
    const planned = planStudioPlacement(snapshot.definition, source, target);
    if (planned.kind === "unavailable") {
      setStatus(
        planned.reason === "scope_change"
          ? "This field uses its current repeat group scope. Add a new field in the other group."
          : "The destination changed. Choose a placement again.",
      );
      return;
    }
    if (apply(planned.commands)) {
      setPage(planned.address.stepId);
      setSelected(planned.address);
    }
  }

  function moveSelected(direction: -1 | 1): void {
    if (!step || !target || !proceed()) return;
    const siblings = target.groups?.length
      ? studioFieldsAt(snapshot.definition, target)
      : displayFields(step);
    const index = siblings.findIndex(({ id }) => id === target.fieldId);
    if (!siblings[index + direction]) return;
    const before = siblings[index + (direction === 1 ? 2 : -1)]?.id;
    const { fieldId: _field, ...into } = target;
    place({ kind: "existing", address: target }, { ...into, ...(before && { before }) });
  }

  function beginDrag(event: DragEvent, source: StudioPlacementSource): void {
    if (!proceed()) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = source.kind === "new" ? "copy" : "move";
    event.dataTransfer.setData("text/plain", "Fieldwork Studio field");
    drag.current = { source, version: snapshot.workingVersion };
    setDragging(true);
  }

  function finishDrag(): void {
    drag.current = null;
    setDragging(false);
  }

  function drop(event: DragEvent, target: StudioPlacement): void {
    event.preventDefault();
    event.stopPropagation();
    const active = drag.current;
    finishDrag();
    if (!active || !proceed()) return;
    if (active.version !== snapshot.workingVersion) {
      setStatus("The working copy changed during the drag. Try the placement again.");
      return;
    }
    place(active.source, target);
  }

  function discardSettings(): void {
    setPending(false);
    resetInspector((current) => current + 1);
    setStatus("Unapplied settings discarded.");
  }

  async function refreshHistory() {
    const data = await request<StudioData>("/api/studio");
    setHistory(data.history.items);
    return data;
  }

  async function reviewServerDraft(captured?: AuthoringCandidate): Promise<void> {
    try {
      const data = await request<StudioData>("/api/studio");
      if (!isDraftData(data)) throw new Error("The editable draft is unavailable.");

      setUnverifiedSave(null);
      if (captured && draft.recoverSave(captured, remoteDraft(data))) {
        setHistory(data.history.items);
        setLive(data.live);
        setStatus("Draft saved.");
        return;
      }

      setRemote(data);
      setMode("conflict");
      setStatus("The server draft needs review. Your edits are still here.");
    } catch {
      if (captured) setUnverifiedSave(captured);
      setStatus("Could not verify the server draft. Your edits are still here.");
    }
  }

  function resolveServerDraft(choice: "keep-local" | "use-remote"): void {
    if (!remote) return;
    const result = draft.reconcile(remoteDraft(remote), choice, snapshot.workingVersion);
    if (result.kind !== "reconciled") {
      setStatus("The server draft could not be adopted.");
      return;
    }
    synchronizeScenarios();
    setLive(remote.live);
    setHistory(remote.history.items);
    setRemote(null);
    setSelected(null);
    setMode("edit");
    setStatus(
      choice === "keep-local"
        ? "Your edits are ready to save against the current version."
        : "Server draft loaded.",
    );
  }

  async function save() {
    const captured = draft.capture();
    setBusy(true);
    try {
      const result = await request<Result>("/api/studio/save", captured);
      if (result.kind === "saved" && draft.acknowledge(captured, result.editable)) {
        setStatus("Draft saved.");
      } else if (result.kind === "rejected" && result.problem.code === "STALE_REVISION") {
        await reviewServerDraft(captured);
      } else {
        setStatus("Save rejected. Your edits are still here.");
      }
    } catch {
      await reviewServerDraft(captured);
    } finally {
      setBusy(false);
    }
  }

  async function publish() {
    const captured = plan?.candidate;
    if (!captured || !plan) return;
    setBusy(true);
    try {
      const command = prepareStudioPublication(captured, plan.publicationId, plan.cutover);
      const result = await request<Result>("/api/studio/publish", command);
      setPublicationUncertain(false);
      if (result.kind === "published") {
        draft.acknowledge(
          captured,
          { id: captured.form.id, version: captured.form.version + 1 },
          result.publication.ref,
        );
        setLive({ ...result.publication, definition: captured.definition });
        setPlan(null);
        setMode("edit");
        setStatus("Revision published.");
        await refreshHistory().catch(() => {});
      } else {
        setPlan(null);
        setMode("edit");
        if (result.kind === "rejected" && result.problem.code === "STALE_REVISION") {
          await reviewServerDraft();
        } else {
          setStatus("Publication was rejected. Your edits are still here.");
        }
      }
    } catch {
      setPublicationUncertain(true);
      setStatus("Could not confirm publication. Retry to check the same attempt.");
    } finally {
      setBusy(false);
    }
  }

  async function restore(revisionId: string) {
    setBusy(true);
    try {
      const result = await request<Result>("/api/studio/restore", {
        form: snapshot.editable,
        fromRevisionId: revisionId,
      });
      if (result.kind !== "restored") throw new Error("Could not restore this revision.");
      const data = await refreshHistory();
      if (!isDraftData(data)) throw new Error("The restored form is unavailable.");
      setDraft(startDraft(data));
      setLive(data.live);
      scenarios.updateDefinition(data.editable.definition);
      setSelected(null);
      setMode("edit");
      setStatus("Revision restored as a draft.");
    } catch {
      setStatus("Could not restore this revision. Refresh and check the current draft.");
    } finally {
      setBusy(false);
    }
  }

  const remoteDiff = remote
    ? compareDefinitions(remote.editable.definition, snapshot.definition)
    : null;
  const diff = plan?.baseline ? compareDefinitions(plan.baseline, plan.candidate.definition) : null;
  const fallthroughChanges =
    plan?.baseline?.formatVersion === 2
      ? inspectStudioFallthroughChanges(plan.baseline, plan.candidate.definition)
      : [];

  const showConflict = mode === "conflict" && remote !== null;
  const showReview = mode === "review" && plan !== null;
  const showWorkspace = !showConflict && !showReview && mode !== "history" && mode !== "routes";

  function routeDestination(definition: Definition | null, id: string | null): string {
    if (id === null) return "Finish form";
    const destination =
      definition?.formatVersion === 2 ? definition.steps.find((step) => step.id === id) : null;
    return destination ? stepTitle(destination) : id;
  }
  return (
    <>
      <header className="page-heading heading-actions">
        <div>
          <h1>Form studio</h1>
          <p>Vendor registration</p>
        </div>
        <div className="studio-toolbar">
          {unverifiedSave ? (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await reviewServerDraft(unverifiedSave);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Check server draft
            </button>
          ) : null}
          <button
            type="button"
            className="secondary"
            disabled={busy || pending || !!plan || !!remote || !!unverifiedSave || !snapshot.dirty}
            onClick={() => void save()}
          >
            Save draft
          </button>
          <button
            type="button"
            disabled={busy || !!plan || !!remote || !!unverifiedSave}
            onClick={() => {
              if (!proceed()) return;
              setPlan({
                candidate: draft.capture(),
                baseline: live?.definition ?? null,
                publicationId: crypto.randomUUID(),
                cutover: "finish-drafts",
              });
              setMode("review");
            }}
          >
            Review and publish
          </button>
        </div>
      </header>
      <div className="studio-tabs">
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "edit"}
          onClick={() => {
            if (proceed()) setMode("edit");
          }}
        >
          Build
        </button>
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "routes"}
          onClick={() => {
            if (!proceed()) return;
            setSelected(null);
            setMode("routes");
          }}
        >
          Routes
        </button>
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "preview"}
          onClick={() => {
            if (proceed()) setMode("preview");
          }}
        >
          Preview
        </button>
        <button
          type="button"
          className="secondary"
          aria-pressed={mode === "history"}
          onClick={() => {
            if (proceed()) setMode("history");
          }}
        >
          History
        </button>
        <span>{snapshot.dirty ? "Unsaved changes" : "Draft up to date"}</span>
      </div>
      <p role="status">{status}</p>
      {references.length ? (
        <section className="card studio-page" aria-label="Field dependencies">
          <h2>Used by</h2>
          <ul>
            {distinctSettings(references).map(({ source, location }) => {
              const affected =
                location?.field &&
                studioFieldsAt(snapshot.definition, location.field).find(
                  ({ id }) => id === location.field?.fieldId,
                );
              const pageTitle = snapshot.definition.steps.find(({ id }) => id === location?.stepId);
              const label = affected?.label ?? (pageTitle ? stepTitle(pageTitle) : "Form settings");
              return (
                <li key={JSON.stringify(source)}>
                  {location ? (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        if (!proceed()) return;
                        setMode("edit");
                        setPage(location.stepId);
                        setSelected(location.field ?? null);
                        setReferences([]);
                        setStatus("");
                        requestAnimationFrame(() => focusStudioSetting(location.property));
                      }}
                    >
                      Open {label} {settingLabel(location.property)}
                    </button>
                  ) : (
                    label
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {showConflict ? (
        <section className="card studio-page">
          <h2>Review server draft</h2>
          <p>
            Server version {remote.editable.ref.version} · local base version{" "}
            {snapshot.editable.version}
          </p>
          <p>Changes in your working copy compared with the server draft.</p>
          {remoteDiff?.ok && remoteDiff.value.length ? (
            <ul>
              {remoteDiff.value.map((item, index) => (
                <li key={index}>
                  {item.kind} · {describeChange(item)}
                </li>
              ))}
            </ul>
          ) : (
            <p>The definition matches the server draft.</p>
          )}
          <div className="studio-toolbar">
            <button type="button" onClick={() => resolveServerDraft("keep-local")}>
              Keep my working copy
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => resolveServerDraft("use-remote")}
            >
              Use server draft
            </button>
          </div>
        </section>
      ) : null}
      {showReview ? (
        <section className="card studio-page">
          <h2>Review publication</h2>
          <label>
            Earlier revision access
            <select
              value={plan.cutover}
              disabled={busy || publicationUncertain}
              onChange={(event) => {
                const choice = Object.keys(cutovers).find(
                  (key) => key === event.currentTarget.value,
                ) as StudioCutover | undefined;
                if (choice) setPlan({ ...plan, cutover: choice });
              }}
            >
              {Object.entries(cutovers).map(([value, { label }]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p>{cutovers[plan.cutover].description}</p>
          {diff?.ok ? (
            <ul>
              {diff.value.map((item, index) => (
                <li key={index}>
                  {item.kind} · {describeChange(item)}
                </li>
              ))}
            </ul>
          ) : null}
          {fallthroughChanges.length ? (
            <>
              <h3>Default route changes</h3>
              <ul>
                {fallthroughChanges.map(({ stepId, before, after }) => (
                  <li key={stepId}>
                    {routeDestination(plan.candidate.definition, stepId)} ·{" "}
                    {routeDestination(plan.baseline, before)} →{" "}
                    {routeDestination(plan.candidate.definition, after)}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
          {diff?.ok && !diff.value.length ? (
            <p>The definition matches the current live revision.</p>
          ) : null}
          <button type="button" disabled={busy} onClick={() => void publish()}>
            {publicationUncertain ? "Retry publication" : "Publish revision"}
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy || publicationUncertain}
            onClick={() => {
              setPlan(null);
              setMode("edit");
            }}
          >
            Keep editing
          </button>
        </section>
      ) : null}
      {mode === "history" ? (
        <section className="card studio-page">
          <h2>Published revisions</h2>
          <ul className="studio-revisions">
            {history.map((revision) => (
              <li key={revision.ref.revisionId}>
                <span>
                  Version {revision.editableVersion ?? "—"} · {revision.acceptance}
                </span>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy || !!unverifiedSave || snapshot.dirty}
                  onClick={() => void restore(revision.ref.revisionId)}
                >
                  Restore as draft
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {mode === "routes" ? (
        <div className="studio-routes-workspace">
          <StudioRoutes
            definition={snapshot.definition}
            selected={step.id}
            select={(id) => {
              if (proceed()) setPage(id);
            }}
            preview={(id) => {
              if (proceed()) {
                setPage(id);
                setMode("preview");
              }
            }}
          />
          <aside className="card studio-side" aria-label="Route settings">
            <StudioPageSettings
              key={`${step.id}:${snapshot.workingVersion}:${inspectorGeneration}`}
              definition={snapshot.definition}
              step={step}
              apply={apply}
              pending={setPending}
            />
            {pending ? (
              <button type="button" className="secondary" onClick={discardSettings}>
                Discard unapplied settings
              </button>
            ) : null}
          </aside>
        </div>
      ) : null}
      {showWorkspace ? (
        <div className="studio-workspace">
          <aside className="card studio-side" aria-label="Page outline and field palette">
            <h2>Pages</h2>
            {snapshot.definition.steps.map((entry) => (
              <button
                type="button"
                className="studio-outline-row"
                key={entry.id}
                aria-pressed={entry.id === step.id}
                onDragOver={(event) => {
                  if (dragging && mode === "edit") event.preventDefault();
                }}
                onDrop={(event) => drop(event, { stepId: entry.id })}
                onClick={() => {
                  if (!proceed()) return;
                  setPage(entry.id);
                  setSelected(null);
                }}
              >
                {stepTitle(entry)}
              </button>
            ))}
            {mode === "edit" ? (
              <>
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    if (!proceed()) return;
                    const id = `page-${crypto.randomUUID()}`;
                    if (
                      apply([
                        {
                          type: "step.insert",
                          step: { id, fields: [], layout: [{ type: "heading", text: "New page" }] },
                        },
                      ])
                    ) {
                      setPage(id);
                      setSelected(null);
                    }
                  }}
                >
                  Add page
                </button>
                <h2>Add field</h2>
                {palette.map(({ label, kind }) => (
                  <button
                    type="button"
                    className="studio-outline-row"
                    key={kind}
                    draggable
                    onDragStart={(event) =>
                      beginDrag(event, { kind: "new", field: newField(kind, label) })
                    }
                    onDragEnd={finishDrag}
                    onClick={() => {
                      if (!proceed()) return;
                      place({ kind: "new", field: newField(kind, label) }, scope);
                    }}
                  >
                    {label}
                  </button>
                ))}
                {scope.groups?.length ? (
                  <p className="studio-muted">
                    Insert into {scopeLabel(snapshot.definition, step, scope)}
                  </p>
                ) : null}
              </>
            ) : null}
          </aside>
          {mode === "preview" ? (
            <StudioPreview definition={snapshot.definition} page={step.id} workspace={scenarios} />
          ) : (
            <section className="card studio-page">
              <div className="studio-section-heading">
                <h2>{stepTitle(step)}</h2>
                <div className="studio-toolbar">
                  <button
                    type="button"
                    className="secondary"
                    disabled={!snapshot.canUndo || pending}
                    onClick={() => {
                      if (draft.undo()) synchronizeScenarios();
                    }}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    className="secondary"
                    disabled={!snapshot.canRedo || pending}
                    onClick={() => {
                      if (draft.redo()) synchronizeScenarios();
                    }}
                  >
                    Redo
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  if (proceed()) setSelected(null);
                }}
              >
                Edit page settings
              </button>
              <div className="studio-toolbar" aria-label="Page actions">
                <button
                  type="button"
                  className="secondary"
                  disabled={pending}
                  onClick={() => {
                    const id = `page-${crypto.randomUUID()}`;
                    if (apply([{ type: "step.copy", stepId: step.id, newStepId: id }])) {
                      setPage(id);
                      setSelected(null);
                    }
                  }}
                >
                  Duplicate page
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={pending || snapshot.definition.steps.length === 1}
                  onClick={() => {
                    if (apply([{ type: "step.remove", stepId: step.id }])) setSelected(null);
                  }}
                >
                  Remove page
                </button>
              </div>
              <div className="studio-toolbar" aria-label="Ordering">
                <button
                  type="button"
                  className="secondary"
                  disabled={pending || snapshot.definition.steps[0]?.id === step.id}
                  onClick={() => movePage(-1)}
                >
                  Move page up
                </button>
                <button
                  type="button"
                  className="secondary"
                  disabled={pending || snapshot.definition.steps.at(-1)?.id === step.id}
                  onClick={() => movePage(1)}
                >
                  Move page down
                </button>
                {field ? (
                  <>
                    <button
                      type="button"
                      className="secondary"
                      disabled={pending}
                      onClick={() => moveSelected(-1)}
                    >
                      Move field up
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={pending}
                      onClick={() => moveSelected(1)}
                    >
                      Move field down
                    </button>
                  </>
                ) : null}
              </div>
              <StudioFieldList
                dragging={dragging}
                beginDrag={(event, address) => beginDrag(event, { kind: "existing", address })}
                finishDrag={finishDrag}
                drop={drop}
                fields={displayFields(step)}
                scope={{ stepId: step.id }}
                selected={selected}
                choose={(node) => {
                  if (proceed()) setSelected(node);
                }}
              />
            </section>
          )}
          {mode === "edit" ? (
            <aside className="card studio-side" aria-label="Settings">
              {field && target ? (
                <StudioFieldSettings
                  key={`${JSON.stringify(target)}:${snapshot.workingVersion}:${inspectorGeneration}`}
                  definition={snapshot.definition}
                  target={target}
                  field={field}
                  change={apply}
                  pending={setPending}
                />
              ) : (
                <StudioPageSettings
                  key={`${step.id}:${snapshot.workingVersion}:${inspectorGeneration}`}
                  definition={snapshot.definition}
                  step={step}
                  apply={apply}
                  pending={setPending}
                />
              )}
              {pending ? (
                <button type="button" className="secondary" onClick={discardSettings}>
                  Discard unapplied settings
                </button>
              ) : null}
            </aside>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function settingLabel(path: readonly string[]): string {
  if (path[0] === "visibleWhen") return "visibility rule";
  if (path[0] === "requiredWhen") return "requiredness rule";
  if (path[0] === "branches" && path[1]) return `branch ${Number(path[1]) + 1}`;
  if (path[0] === "options" && path[1]) return `option ${Number(path[1]) + 1} settings`;
  return "settings";
}

function distinctSettings(references: readonly StudioReference[]): readonly StudioReference[] {
  const settings = new Map<string, StudioReference>();
  for (const reference of references) {
    const { location } = reference;
    const key = location
      ? JSON.stringify([location.stepId, location.field, settingLabel(location.property)])
      : JSON.stringify(reference.source);
    if (!settings.has(key)) settings.set(key, reference);
  }
  return [...settings.values()];
}

function focusStudioSetting(path: readonly string[]): void {
  const [property, index] = path;
  const settings = document.querySelector("[aria-label='Settings']");
  const choices = Array.from(
    settings?.querySelectorAll<HTMLElement>("[data-studio-property]") ?? [],
  );
  const control =
    choices.find(
      (entry) =>
        entry.dataset.studioProperty === property &&
        (entry.dataset.studioIndex === undefined || entry.dataset.studioIndex === index) &&
        !(entry instanceof HTMLSelectElement && entry.disabled),
    ) ?? settings?.querySelector<HTMLElement>("input, select, button");
  if (!control) return;

  const details = control.closest("details");
  if (details) details.open = true;
  control.focus();
}

function insertionScope(
  step: Step,
  target: StudioFieldAddress | null,
  field: FlowField | undefined,
): StudioFieldScope {
  if (!target) return { stepId: step.id };
  if (field?.type === "repeat")
    return { stepId: step.id, groups: [...(target.groups ?? []), field.id] };
  return { stepId: step.id, ...(target.groups && { groups: target.groups }) };
}

function scopeLabel(definition: FlowDefinition, step: Step, scope: StudioFieldScope): string {
  const groups = scope.groups ?? [];
  const parent = studioFieldsAt(definition, { stepId: step.id, groups: groups.slice(0, -1) });
  return parent.find(({ id }) => id === groups.at(-1))?.label ?? stepTitle(step);
}

function displayFields(step: Step): readonly FlowField[] {
  const fields = new Map(step.fields.map((field) => [field.id, field]));
  return studioLayoutOf(step).flatMap((node) => {
    const field = node.type === "field" && fields.get(node.field);
    return field ? [field] : [];
  });
}

function describeChange(change: DefinitionChange): string {
  const node = change.kind === "removed" ? change.before : change.after;
  const label = node.id ?? "Form definition";
  if (change.kind !== "changed") return label;
  const detail = change.properties.join(", ");
  if (detail) return `${label} (${detail})`;
  return label;
}

function isDraftData(data: StudioData): data is DraftData {
  return data.editable?.definition.formatVersion === 2;
}

function remoteDraft(data: DraftData): AuthoringRemote {
  return {
    definition: data.editable.definition,
    editable: data.editable.ref,
    published: data.editable.publishedRef,
  };
}

function startDraft(data: DraftData): AuthoringDraft {
  return createAuthoringDraft(remoteDraft(data));
}

const element = document.getElementById("studio-root");
if (!element) throw new Error("Missing the Studio root.");
const root = createRoot(element);
void request<StudioData>("/api/studio")
  .then((data) => {
    if (!isDraftData(data)) throw new Error("The working definition is unavailable.");
    root.render(<Studio initial={data} />);
  })
  .catch(() => root.render(<p role="alert">The form studio is unavailable.</p>));
