import {
  createFetchFormTransport,
  createFormSession,
  inspectFormAnswers,
  projectFormStep,
} from "@makerkit/forms-client";
import type { FormAnswerPath, FormRenderField, FormSession } from "@makerkit/forms-client";
import type {
  AnswerValue,
  Issue,
  ProgressPreview,
  PublishedForm,
  RepeatItem,
  Submission,
} from "@makerkit/forms";

type View = "form" | "requests";

interface RequestSummary {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly stage: string;
  readonly format: string;
  readonly startDate: string;
  readonly destination?: string;
  readonly justification?: string;
  readonly expenses: readonly RepeatItem[];
  readonly total: number;
  readonly revisionId: string;
  readonly reviews: readonly { label: string; status: string }[];
}

function element<T extends HTMLElement>(id: string): T {
  const target = document.getElementById(id);
  if (!target) throw new Error(`Missing funding workspace element ${id}.`);
  return target as T;
}

const role = element<HTMLSelectElement>("actor");
const notice = element("notice");
const workspace = element("workspace");
const navigation = element("navigation");
const draftKey = "northbank-funding-draft";
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
let actor = "staff-member";
let view: View = "form";
let publication: PublishedForm;
let session: FormSession;
let position = 0;
let generation = 0;
let pending = false;
const transport = createFetchFormTransport({
  submitUrl: "/api/funding/submit",
  previewUrl: "/api/funding/preview",
});

const escaped: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
function escape(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") {
    return "";
  }

  return String(value).replace(/[&<>"']/g, (character) => escaped[character] ?? character);
}
function money(cents: unknown): string {
  return currency.format(typeof cents === "number" ? cents / 100 : 0);
}

class RequestError extends Error {
  constructor(
    message: string,
    readonly issues?: readonly Issue[],
  ) {
    super(message);
  }
}

async function request<T>(path: string, body?: unknown): Promise<T> {
  const headers = { "x-funding-demo-actor": actor, "Content-Type": "application/json" };
  const response = await fetch(`/api/funding/${path}`, {
    headers,
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new RequestError(data.error ?? "The request failed.", data.issues);
  return data as T;
}

function startSession(next: PublishedForm, submission?: Submission) {
  publication = next;
  session = createFormSession({
    initial: submission ? { submission } : { form: next.ref },
    publication: next,
    transport,
  });
}

async function loadApplicant() {
  const id = localStorage.getItem(draftKey);
  if (id) {
    try {
      const data = await request<{ submission: Submission; publication: PublishedForm }>(
        `draft/${id}`,
      );
      if (data.submission.status === "draft") {
        startSession(data.publication, data.submission);
        tell("Saved draft resumed.");
        return;
      }
    } catch (error) {
      if (!(error instanceof RequestError) || error.message !== "Draft not found.") throw error;
    }
    localStorage.removeItem(draftKey);
  }
  startSession(await request<PublishedForm>("form"));
}

function tell(message: string) {
  notice.textContent = message;
}

function renderNavigation() {
  navigation.innerHTML =
    actor === "staff-member"
      ? `<button class="secondary" data-action="form" ${view === "form" ? 'aria-current="page"' : ""}>Funding application</button>
       <button class="secondary" data-action="requests" ${view === "requests" ? 'aria-current="page"' : ""}>Track requests</button>`
      : "<strong>Assigned requests</strong>";
}

async function render() {
  const version = ++generation;
  renderNavigation();

  if (view === "requests") {
    const requests = await request<readonly RequestSummary[]>("requests");
    if (version === generation) renderRequests(requests);
    return;
  }

  if (!session) await loadApplicant();
  if (version !== generation) return;

  const current = await session.preview();
  if (version !== generation) return;
  if (current.kind === "ready") renderForm(current.progress);
  if (current.kind === "rejected")
    throw new RequestError(current.problem.code, current.problem.issues);
}

function fieldMarkup(node: FormRenderField): string {
  const { field, value, rows, required } = node;
  const label = escape(field.label);
  if (field.type === "calculated")
    return `<p class="total">Requested total <output>${money(value)}</output></p>`;
  if (field.type === "repeat") {
    const items = rows ?? [];
    const markup = items
      .map(
        (row, index) => `
      <fieldset class="expense">
        <legend>${label} ${index + 1}</legend>
        ${row.fields.map(fieldMarkup).join("")}
        <button type="button" class="secondary danger" data-action="remove-expense" data-row="${escape(row.id)}">Remove expense ${index + 1}</button>
      </fieldset>`,
      )
      .join("");
    return `${markup}<button type="button" class="secondary" data-action="add-expense" ${items.length >= field.maxItems ? "disabled" : ""}>Add expense</button>`;
  }

  const path = escape(JSON.stringify(node.path));
  const attributes = `data-path="${path}" ${required ? 'aria-required="true"' : ""}`;
  let control = `<input ${attributes} value="${escape(value)}" />`;
  let caption = label;
  if (field.type === "choice") {
    const options = (node.options ?? []).map(
      ({ id, label }) =>
        `<option value="${escape(id)}" ${id === value ? "selected" : ""}>${escape(label)}</option>`,
    );
    control = `<select ${attributes}><option value="">Choose an option</option>${options.join("")}</select>`;
  }
  if (field.type === "date")
    control = `<input type="date" ${attributes} value="${escape(value)}" />`;
  if (field.type === "number") {
    caption = "Amount (USD)";
    const displayed = typeof value === "number" ? (value / 100).toFixed(2) : "";
    control = `<input type="number" min="0.01" step="0.01" ${attributes} value="${displayed}" />`;
  }
  if (field.id === "justification") control = `<textarea ${attributes}>${escape(value)}</textarea>`;
  return `<label class="field">${caption}${control}</label>`;
}

function renderForm(progress: ProgressPreview) {
  const step = progress.steps[position];
  if (!step) return;
  const nodes = projectFormStep({
    definition: publication.definition,
    step,
    answers: session.getSnapshot().answers,
    ...(progress.calculations && { calculations: progress.calculations }),
  });
  const markup = nodes
    .map((node) => {
      if (node.type === "field") return fieldMarkup(node);
      if (node.type === "heading") return `<h2>${escape(node.text)}</h2>`;
      return "";
    })
    .join("");

  workspace.innerHTML = `
    <div class="work-grid">
      <section class="card">
        <ol class="steps">
          <li ${position === 0 ? 'aria-current="step"' : ""}>Activity</li>
          <li ${position === 1 ? 'aria-current="step"' : ""}>Budget</li>
        </ol>
        ${markup}
        <ul class="errors" id="funding-errors" role="alert"></ul>
        <div class="actions">
          ${position > 0 ? '<button class="secondary" data-action="back">Back</button>' : ""}
          <button class="secondary" data-action="save">Save draft</button>
          ${
            position < progress.steps.length - 1
              ? '<button data-action="next">Continue to budget</button>'
              : '<button data-action="finalize">Send for approval</button>'
          }
        </div>
      </section>
      <aside class="card aside">
        <h3>Where it goes</h3>
        <ol><li>Supervisor</li><li>Department</li><li>Finance</li></ol>
        <p class="hint">Your request advances when each reviewer approves. You can follow it under Track requests.</p>
      </aside>
    </div>`;
}

function expenseSummary(expenses: readonly RepeatItem[]) {
  return expenses
    .map(({ values }) => `<li>${escape(values.item)} · ${money(values.cents)}</li>`)
    .join("");
}

function renderRequests(requests: readonly RequestSummary[]) {
  const title = actor === "staff-member" ? "Your requests" : "Approval inbox";
  const records = requests
    .map((record) => {
      const timeline = record.reviews
        .map(
          ({ label, status }) =>
            `<li data-status="${escape(status)}">${escape(label)} · ${escape(status)}</li>`,
        )
        .join("");
      const actions =
        actor !== "staff-member" && record.status === "pending"
          ? `
      <div class="actions">
        <button data-action="approve" data-id="${escape(record.id)}">Approve</button>
        <button class="secondary danger" data-action="reject" data-id="${escape(record.id)}">Reject</button>
      </div>`
          : "";

      return `<article class="card">
      <div class="request-top"><h3>${escape(record.title)}</h3><span class="amount">${money(record.total)}</span></div>
      <p>${escape(record.startDate)} · ${record.format === "travel" ? escape(record.destination) : "Online"}</p>
      <ul class="timeline" aria-label="Approval history">${timeline}</ul>
      <p><strong>${escape(record.status === "pending" ? `With ${record.stage}` : record.status)}</strong></p>
      <details><summary>Review budget</summary><ul>${expenseSummary(record.expenses)}</ul>
        ${record.justification ? `<p>${escape(record.justification)}</p>` : ""}</details>
      ${actions}
    </article>`;
    })
    .join("");
  workspace.innerHTML = `<h2>${title}</h2><div class="requests">${records || '<p class="card">No requests here yet.</p>'}</div>`;
}

workspace.addEventListener("input", (event) => {
  const input = event.target;
  if (!(
    input instanceof HTMLInputElement ||
    input instanceof HTMLSelectElement ||
    input instanceof HTMLTextAreaElement
  ))
    return;
  if (!input.dataset.path) return;
  let value: AnswerValue | undefined = input.value || undefined;
  if (input instanceof HTMLInputElement && input.type === "number" && input.value) {
    value = Math.round(input.valueAsNumber * 100);
  }
  const path = JSON.parse(input.dataset.path) as FormAnswerPath;
  session.setAnswerAt(path, value);
});

workspace.addEventListener("change", (event) => {
  const input = event.target;
  const changesVisibility =
    input instanceof HTMLSelectElement ||
    (input instanceof HTMLInputElement && input.type === "number");
  if (changesVisibility) void render().catch(showError);
});

function showError(error: unknown) {
  tell(error instanceof Error ? error.message : "The request could not be completed.");
  const target = document.getElementById("funding-errors");
  if (!target || !(error instanceof RequestError)) return;

  target.replaceChildren();
  for (const issue of error.issues ?? []) {
    const item = document.createElement("li");
    const control = [...workspace.querySelectorAll<HTMLElement>("[data-path]")].find(
      (field) => field.dataset.path === JSON.stringify(issue.path),
    );
    if (control) control.setAttribute("aria-invalid", "true");
    const label = control?.closest("label")?.childNodes[0]?.textContent;
    item.textContent = `${label ?? issue.path.join(" › ")} · ${issue.code.replaceAll("_", " ")}`;
    target.append(item);
  }
}

async function writeRequest(intent: "save" | "finalize") {
  const { status } = session.getSnapshot();
  if (status === "uncertain") {
    return session.retry();
  }
  if (intent === "save") {
    return session.save();
  }

  if (status === "editing") {
    await clearInactiveAnswers();
  }
  return session.finalize();
}

async function clearInactiveAnswers(): Promise<void> {
  const preview = await session.preview();
  if (preview.kind !== "ready") {
    return;
  }

  // Keep draft answers available while the applicant changes their mind.
  const activity = inspectFormAnswers({
    definition: publication.definition,
    answers: session.getSnapshot().answers,
    progress: preview.progress,
  });

  for (const path of activity.inactivePaths) {
    session.setAnswerAt(path, undefined);
  }
}

async function save(intent: "save" | "finalize") {
  const result = await writeRequest(intent);

  if (result.kind === "rejected") {
    const message =
      result.problem.code === "INVALID_ANSWERS"
        ? "Check the highlighted answers before submitting."
        : result.problem.code;
    throw new RequestError(message, result.problem.issues);
  }
  if (result.kind === "uncertain") {
    throw new RequestError("Could not confirm the write. Use the same action to retry safely.");
  }
  if (result.kind === "blocked") throw new RequestError("Reload to check the current draft.");

  if (result.receipt.status === "draft") {
    localStorage.setItem(draftKey, result.receipt.submission.id);
    tell("Draft saved. You can return to it later.");
    return;
  }

  localStorage.removeItem(draftKey);
  position = 0;
  startSession(await request<PublishedForm>("form"));
  view = "requests";
  tell("Funding request sent to your supervisor.");
}

async function act(button: HTMLButtonElement) {
  const { action, id, row } = button.dataset;
  if (action === "form" || action === "requests") view = action;
  if (action === "next") position += 1;
  if (action === "back") position -= 1;
  if (action === "add-expense") {
    session.editRepeat(["expenses"], {
      op: "append",
      item: { id: crypto.randomUUID(), values: {} },
    });
  }
  if (action === "remove-expense" && row) {
    session.editRepeat(["expenses"], { op: "remove", itemId: row });
  }
  if (action === "save" || action === "finalize") await save(action);
  if ((action === "approve" || action === "reject") && id) {
    await request(`decide/${id}`, { decision: action === "approve" ? "approved" : "rejected" });
    tell("Decision recorded.");
  }
  await render();
}

document.addEventListener("click", (event) => {
  const button =
    event.target instanceof Element ? event.target.closest("button[data-action]") : null;
  if (!(button instanceof HTMLButtonElement) || pending || button.disabled) return;
  pending = true;
  role.disabled = true;
  button.disabled = true;
  void act(button)
    .catch(showError)
    .finally(() => {
      pending = false;
      role.disabled = false;
      button.disabled = false;
    });
});

role.addEventListener("change", () => {
  actor = role.value;
  view = actor === "staff-member" ? "form" : "requests";
  tell("");
  void render().catch(showError);
});

void render().catch(showError);
