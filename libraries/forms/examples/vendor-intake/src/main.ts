import type {
  Answers,
  FinalizationPreview,
  Issue,
  ProgressStep,
  PublishedForm,
  SubmissionView,
} from "@makerkit/forms";
import {
  createFetchFormTransport,
  createFormSession,
  createFormProgress,
  projectFormStep,
} from "@makerkit/forms-client";
import type { FormSessionResult, SubmitFailure } from "@makerkit/forms-client";
import { answerSummary } from "./answer-summary.ts";
import { chooseResolutions } from "./conflicts.ts";
import { button, controlId, stepTitle } from "./fields.ts";
import { createApplicantWidgets } from "./applicant.tsx";
import { request } from "./http.ts";

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element ${id}.`);
  return element as T;
}

const formElement = byId<HTMLFormElement>("intake");
const status = byId("status");
const retryButton = byId<HTMLButtonElement>("retry");
const reconcileButton = byId<HTMLButtonElement>("reconcile");

function heading(text: string): HTMLHeadingElement {
  const element = document.createElement("h2");
  element.textContent = text;
  element.tabIndex = -1;
  return element;
}

interface VendorView extends SubmissionView {
  readonly canCorrect: boolean;
  readonly uploads: Readonly<Record<string, string>>;
  readonly lookupLabels: Readonly<Record<string, string>>;
}

interface Correction {
  readonly publication: PublishedForm;
  readonly answers: Answers;
  readonly uploads: Readonly<Record<string, string>>;
  readonly lookupLabels: Readonly<Record<string, string>>;
}

async function start(): Promise<void> {
  const url = new URL(location.href);
  const useHookForm = url.searchParams.get("binding") === "rhf";
  const loadBinding = useHookForm
    ? import("./hook-form-applicant.tsx").then(({ hookFormBinding }) => hookFormBinding)
    : import("./tanstack-applicant.tsx").then(({ tanstackBinding }) => tanstackBinding);
  const draftId = url.searchParams.get("draft");
  const correctId = url.searchParams.get("correct");
  const correction = correctId
    ? await request<Correction | null>(`/api/corrections/${encodeURIComponent(correctId)}`)
    : null;
  if (correctId && !correction) {
    status.textContent = "This registration is not available for correction.";
    return;
  }
  const view =
    !correction && draftId
      ? await request<VendorView | null>(`/api/drafts/${encodeURIComponent(draftId)}`)
      : null;
  const isCorrection = Boolean(correction || view?.submission.amendsSubmissionId);
  const publication =
    correction?.publication ?? view?.publication ?? (await request<PublishedForm>("/api/form"));
  const initial =
    correctId && correction
      ? { form: publication.ref, answers: correction.answers, amendsSubmissionId: correctId }
      : { form: publication.ref };
  const session = createFormSession({
    initial: view ? { submission: view.submission } : initial,
    publication,
    transport: createFetchFormTransport({ submitUrl: "/api/submit", previewUrl: "/api/preview" }),
  });
  if (publication.definition.formatVersion !== 2) throw new Error("Expected a step-based form.");
  const configuredSteps = new Map(publication.definition.steps.map((step) => [step.id, step]));
  const progress = createFormProgress(session, {
    ...(view && { initial: view.progress }),
    startAt: correction ? "first" : "first-incomplete",
  });
  if (!view && (await progress.refresh()).kind !== "ready") {
    throw new Error("The form preview is unavailable.");
  }

  const uploadedNames = new Map(Object.entries(correction?.uploads ?? view?.uploads ?? {}));
  const lookupLabels = new Map(
    Object.entries(correction?.lookupLabels ?? view?.lookupLabels ?? {}),
  );
  let afterWrite: (() => void) | undefined;
  let lastIssues: readonly Issue[] = [];
  const { Applicant, notation } = await loadBinding;
  const widgets = createApplicantWidgets(Applicant, notation, {
    lookupLabels,
    submit: () => perform(advance),
    edit(path, value) {
      session.setAnswerAt(path, value);
      lastIssues = lastIssues.filter((issue) => controlId(issue.path) !== controlId(path));
      if (
        !lastIssues.length &&
        status.textContent === "Check the highlighted fields before continuing."
      ) {
        status.textContent = "";
      }
      scheduleLivePreview();
    },
    editRepeat(path, edit) {
      session.editRepeat(path, edit);
      if (edit.op === "remove") {
        const removed = [...path, edit.itemId];
        lastIssues = lastIssues.filter(
          (issue) => !removed.every((part, index) => issue.path[index] === part),
        );
      }
      scheduleLivePreview();
    },
    rowsChanged(focusId) {
      render();
      widgets.applyIssues(lastIssues, session.getSnapshot().answers);
      document.getElementById(focusId)?.focus();
    },
    upload,
    filename: (id) => uploadedNames.get(id) ?? "Uploaded document",
  });

  function redrawWithFocus(): void {
    const previous = document.activeElement;
    const id =
      previous instanceof HTMLElement && formElement.contains(previous) ? previous.id : null;
    const selectionStart = previous instanceof HTMLInputElement ? previous.selectionStart : null;
    const selectionEnd = previous instanceof HTMLInputElement ? previous.selectionEnd : null;

    render();
    if (!id) return;
    const next = document.getElementById(id);
    if (!next) {
      formElement.querySelector("h2")?.focus();
      return;
    }
    next.focus();
    if (next instanceof HTMLInputElement && selectionStart !== null && selectionEnd !== null) {
      next.setSelectionRange(selectionStart, selectionEnd);
    }
  }

  function scheduleLivePreview(): void {
    void progress.schedule().then((result) => {
      if (result.kind === "rejected" && result.problem.code === "STALE_REVISION") {
        offerRecovery();
      } else if (result.kind === "ready") {
        if (result.change === "step") render(true);
        if (result.change === "view") redrawWithFocus();
      }
    });
  }

  function showIssues(issues: readonly Issue[]): void {
    lastIssues = issues;
    const mapped = widgets.applyIssues(issues, session.getSnapshot().answers);
    if (issues.some((issue) => issue.code === "too_few_items")) {
      status.textContent = "Add at least one company contact.";
    } else if (mapped.form.length && !mapped.focusId) {
      status.textContent = "Review the registration details before continuing.";
    } else {
      status.textContent = "Check the highlighted fields before continuing.";
    }
    if (mapped.focusId) document.getElementById(mapped.focusId)?.focus();
  }

  function offerRecovery(): void {
    afterWrite = undefined;
    reconcileButton.hidden = false;
    status.textContent = "This draft was updated elsewhere. Your edits are still here.";
  }

  function handleWrite(result: FormSessionResult): void {
    retryButton.hidden = result.kind !== "uncertain";
    if (result.kind === "committed") {
      lastIssues = [];
      widgets.applyIssues([], session.getSnapshot().answers);
      reconcileButton.hidden = true;
      const nextUrl = new URL(location.href);
      nextUrl.searchParams.set("draft", result.receipt.submission.id);
      nextUrl.searchParams.delete("correct");
      history.replaceState(null, "", nextUrl);
      updateBindingLink();
      status.textContent = result.receipt.status === "draft" ? "Draft saved." : "";
      afterWrite?.();
      afterWrite = undefined;
    } else if (result.kind === "uncertain") {
      status.textContent = "The save could not be confirmed. Retry to check the result.";
    } else if (
      (result.kind === "rejected" && result.problem.code === "SUBMISSION_ERASED") ||
      (result.kind === "blocked" && result.reason === "erased")
    ) {
      // The session dropped its answers; show that instead of an editable, empty form.
      render();
      status.textContent = "This registration was erased.";
    } else if (result.kind === "rejected" && result.problem.code === "PREVIEW_MISMATCH") {
      status.textContent = "Your answers changed. Review them again before submitting.";
    } else if (
      (result.kind === "rejected" && result.problem.code === "STALE_REVISION") ||
      (result.kind === "blocked" && result.reason === "conflict")
    ) {
      offerRecovery();
    } else if (
      result.kind === "rejected" &&
      (result.problem.code === "SUBMISSION_ALREADY_AMENDED" ||
        result.problem.reason === "CORRECTION_NOT_REQUESTED")
    ) {
      status.textContent = "This registration is no longer available for correction.";
    } else if (result.kind === "rejected" && result.problem.issues?.length) {
      showIssues(result.problem.issues);
    } else {
      status.textContent = "The form could not be saved.";
    }
  }

  async function perform(action: () => Promise<void>): Promise<void> {
    progress.cancel();
    const controls = formElement.querySelectorAll<
      HTMLButtonElement | HTMLInputElement | HTMLSelectElement
    >("button,input,select");
    const enabled = [...controls].filter((control) => !control.disabled);
    for (const control of enabled) control.disabled = true;
    retryButton.disabled = true;
    reconcileButton.disabled = true;
    try {
      await action();
    } catch {
      status.textContent = "The form service is unavailable. Try again.";
    } finally {
      const { status: current } = session.getSnapshot();
      if (current !== "uncertain" && current !== "erased") {
        for (const control of controls) {
          control.disabled = control.hasAttribute("data-at-limit");
        }
      }
      retryButton.disabled = false;
      reconcileButton.disabled = false;
      formElement.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
    }
  }

  retryButton.addEventListener("click", () => {
    void perform(async () => handleWrite(await session.retry()));
  });

  function upload(file: File, complete: (id: string) => void): void {
    void perform(async () => {
      const uploadKey = crypto.randomUUID();
      const send = () =>
        fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
          method: "POST",
          headers: { "Content-Type": file.type, "Idempotency-Key": uploadKey },
          body: file,
        });
      const result = await send().catch(() => send());
      if (!result.ok) {
        status.textContent = "Could not upload this file. Use a PDF or text file up to 256 KiB.";
        return;
      }
      const { id, filename } = (await result.json()) as { id: string; filename: string };
      uploadedNames.set(id, filename);
      complete(id);
      status.textContent = "File uploaded.";
    });
  }

  function fieldLabel(fieldId: string): string {
    for (const step of configuredSteps.values()) {
      const field = step.fields.find((entry) => entry.id === fieldId);
      if (field) return field.label;
    }
    return fieldId;
  }

  async function reconcileDraft(): Promise<void> {
    const ref = session.getSnapshot().submission;
    if (!ref) return;

    const latest = await request<VendorView | null>(`/api/drafts/${encodeURIComponent(ref.id)}`);
    if (!latest) {
      status.textContent = "The latest draft is unavailable. Your edits are still here.";
      return;
    }

    for (const [id, filename] of Object.entries(latest.uploads)) uploadedNames.set(id, filename);
    for (const [id, label] of Object.entries(latest.lookupLabels)) lookupLabels.set(id, label);
    let result = session.rebase(latest.submission);
    if (result.kind === "conflict") {
      const choices = await chooseResolutions(result.fields, fieldLabel);
      if (!choices) return;
      result = session.rebase(latest.submission, choices);
    }
    if (result.kind !== "rebased") {
      status.textContent =
        result.kind === "blocked" && result.reason === "finalized"
          ? "This registration was already submitted in another tab."
          : "Could not adopt the saved draft. Your edits are still here.";
      return;
    }

    lastIssues = [];
    const preview = await progress.refresh();
    if (preview.kind !== "ready") progress.replace(latest.progress);
    if (preview.kind === "rejected" && preview.problem.code === "STALE_REVISION") {
      render(true);
      offerRecovery();
      return;
    }
    reconcileButton.hidden = true;
    status.textContent = session.getSnapshot().dirty
      ? "Draft updated. Review and save your remaining edits."
      : "Draft updated to the latest saved answers.";
    render(true);
  }

  reconcileButton.addEventListener("click", () => {
    void perform(reconcileDraft);
  });

  async function advance(): Promise<void> {
    const preview = await progress.refresh();
    if (
      (preview.kind === "rejected" && preview.problem.code === "STALE_REVISION") ||
      (preview.kind === "unavailable" && preview.reason === "conflict")
    ) {
      offerRecovery();
      return;
    }
    if (preview.kind !== "ready") {
      status.textContent = "The answers could not be checked. Try again.";
      return;
    }

    const { active, next } = progress.getSnapshot();
    if (preview.change === "step" || !active) {
      render(true);
      return;
    }
    if (!active.complete) {
      render();
      showIssues(active.issues ?? []);
      return;
    }

    if (!next) {
      afterWrite = () => render(true);
      handleWrite(await session.finalize());
      return;
    }

    afterWrite = () => {
      progress.selectStep(next.id);
      render(true);
    };
    handleWrite(await session.save());
  }

  async function reviewAnswers(): Promise<void> {
    const { submission: currentSubmission, dirty } = session.getSnapshot();
    let submission = currentSubmission;
    if (!submission || dirty) {
      afterWrite = undefined;
      const saved = await session.save();
      handleWrite(saved);
      if (saved.kind !== "committed") return;
      submission = saved.receipt.submission;
    }

    const result = await request<
      { kind: "ready"; preview: FinalizationPreview } | { kind: "rejected"; problem: SubmitFailure }
    >("/api/finalization-preview", { submission });
    if (result.kind === "rejected") {
      handleWrite(result);
      return;
    }

    const dialog = document.createElement("dialog");
    dialog.className = "confirmation-dialog";
    dialog.setAttribute("aria-labelledby", "confirmation-heading");
    const title = heading("Review your answers");
    title.id = "confirmation-heading";
    const summary = answerSummary({
      definition: publication.definition,
      answers: result.preview.answers,
      lookupLabel: (id) => lookupLabels.get(id) ?? id,
      attachment: (id) => document.createTextNode(uploadedNames.get(id) ?? "Supporting document"),
    });
    summary.tabIndex = 0;
    summary.setAttribute("role", "region");
    summary.setAttribute("aria-label", "Registration answers");
    const actions = document.createElement("div");
    actions.className = "actions";
    const edit = button("Keep editing");
    edit.className = "secondary";
    edit.addEventListener("click", () => dialog.close());
    const confirm = button(isCorrection ? "Confirm correction" : "Confirm and submit");
    confirm.addEventListener("click", () => {
      dialog.close();
      afterWrite = () => render(true);
      void perform(async () => {
        handleWrite(await session.finalize({ expectedPreviewToken: result.preview.token }));
      });
    });
    actions.append(edit, confirm);
    dialog.append(title, summary, actions);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.body.append(dialog);
    dialog.showModal();
    title.focus();
  }

  function renderNavigation(): void {
    const navigation = byId("steps");
    navigation.replaceChildren();
    const { steps, active } = progress.getSnapshot();
    for (const [index, state] of steps.entries()) {
      const step = configuredSteps.get(state.id);
      if (!step) continue;

      const item = document.createElement("li");
      const indicator = document.createElement("span");
      indicator.className = "step-indicator";
      indicator.setAttribute("aria-hidden", "true");
      indicator.textContent = state.complete && state.id !== active?.id ? "✓" : String(index + 1);
      const name = document.createElement("span");
      name.textContent = stepTitle(step);
      item.append(indicator, name);
      item.dataset.complete = String(state.complete);
      if (state.id === active?.id) item.setAttribute("aria-current", "step");
      navigation.append(item);
    }
  }

  function renderLayout(step: ProgressStep, title: string): void {
    const { answers, hydration } = session.getSnapshot();
    const { calculations, decimalCalculations } = progress.getSnapshot();
    const nodes = projectFormStep({
      definition: publication.definition,
      step,
      answers,
      calculations,
      decimalCalculations,
    });
    formElement.append(widgets.host);
    widgets.render({ title, nodes, answers, hydration });
  }

  function render(focus = false): void {
    formElement.replaceChildren();
    if (session.getSnapshot().status === "erased") {
      byId("steps").hidden = true;
      const erased = heading("Registration erased");
      const notice = document.createElement("p");
      notice.textContent = "This registration and its answers were erased.";
      formElement.append(erased, notice);
      return;
    }
    if (session.getSnapshot().status === "finalized") {
      byId("steps").hidden = true;
      const complete = heading(isCorrection ? "Correction received" : "Registration received");
      const confirmation = document.createElement("p");
      confirmation.textContent = isCorrection
        ? "Your corrected registration has been sent for review."
        : "Your vendor registration has been submitted.";
      formElement.append(complete, confirmation);
      if (view?.canCorrect) {
        const link = document.createElement("a");
        const target = new URL(location.href);
        target.searchParams.delete("draft");
        target.searchParams.set("correct", view.submission.ref.id);
        link.href = target.href;
        link.textContent = "Correct registration";
        formElement.append(link);
      }
      if (focus) complete.focus();
      return;
    }

    const { active, previous, next } = progress.getSnapshot();
    const step = active && configuredSteps.get(active.id);
    if (!active || !step) throw new Error("The form has no active step.");
    renderNavigation();
    renderLayout(active, stepTitle(step));

    const actions = document.createElement("div");
    actions.className = "actions";
    if (previous) {
      const back = button("Back");
      back.className = "secondary";
      back.addEventListener("click", () => {
        progress.selectStep(previous.id);
        render(true);
      });
      const save = button("Save draft");
      save.className = "secondary";
      save.addEventListener("click", () => {
        afterWrite = undefined;
        void perform(async () => handleWrite(await session.save()));
      });
      actions.append(back, save);
    }

    const submitLabel = isCorrection ? "Submit correction" : "Submit registration";
    if (!next) {
      const review = button("Review answers");
      review.className = "secondary";
      review.addEventListener("click", () => void perform(reviewAnswers));
      actions.append(review);
    }
    actions.append(button(next ? "Save and continue" : submitLabel, "submit"));
    formElement.append(actions);
    if (focus) formElement.querySelector("h2")?.focus();
  }

  function updateBindingLink(): void {
    const link = byId<HTMLAnchorElement>("switch-binding");
    const target = new URL(location.href);
    if (useHookForm) target.searchParams.delete("binding");
    else target.searchParams.set("binding", "rhf");
    link.href = target.href;
    link.textContent = useHookForm ? "Open in TanStack Form" : "Open in React Hook Form";
  }

  byId("current-binding").textContent = useHookForm ? "React Hook Form" : "TanStack Form";
  updateBindingLink();
  formElement.addEventListener("submit", (event) => {
    event.preventDefault();
    void widgets.submit();
  });
  if (view?.submission.status === "draft") status.textContent = "Draft resumed.";
  if (correction) status.textContent = "Review and correct your answers.";
  render();
}

void start().catch(() => {
  status.textContent = "The vendor registration form is unavailable.";
});
