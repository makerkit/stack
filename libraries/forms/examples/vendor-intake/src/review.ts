import type { Answers, PublishedForm, SubmissionLineage } from "@makerkit/forms";
import { answerSummary } from "./answer-summary.ts";
import { button } from "./fields.ts";
import { request } from "./http.ts";
import type { Decision, ReviewTask } from "./review-store.ts";

interface ReviewDetail {
  readonly task: ReviewTask;
  readonly answers: Answers;
  readonly publication: PublishedForm;
  readonly lineage: SubmissionLineage | null;
  readonly uploads: Readonly<Record<string, string>>;
  readonly lookupLabels: Readonly<Record<string, string>>;
}

const panel = document.querySelector<HTMLElement>("#review")!;
const status = document.querySelector<HTMLElement>("#review-status")!;
const selected = new URL(location.href).searchParams.get("submission");

function labelFor(decision: Decision | null): string {
  if (decision === "approved") return "Approved";
  if (decision === "rejected") return "Rejected";
  if (decision === "correction_requested") return "Correction requested";
  return "Awaiting decision";
}

function decisionBadge(decision: Decision | null): HTMLElement {
  const state = document.createElement("span");
  state.className = "review-state";
  state.dataset.decision = decision ?? "pending";
  state.textContent = labelFor(decision);
  return state;
}

async function renderDetail(submissionId: string): Promise<void> {
  const path = `/api/review/${encodeURIComponent(submissionId)}`;
  const detail = await request<ReviewDetail | null>(path);
  if (!detail) {
    status.textContent = "This registration is unavailable.";
    return;
  }

  panel.replaceChildren();
  const back = document.createElement("a");
  back.href = "/review.html";
  back.textContent = "All reviews";
  const title = document.createElement("h2");
  title.textContent = detail.task.company;
  const header = document.createElement("div");
  header.className = "review-header";
  header.append(back, title, decisionBadge(detail.task.decision));
  if (detail.task.decidedAt) {
    const time = document.createElement("time");
    const decided = new Date(detail.task.decidedAt);
    time.dateTime = decided.toISOString();
    time.textContent = decided.toLocaleString();
    header.append(time);
  }
  panel.append(header);
  const lineage = document.createElement("div");
  lineage.className = "review-lineage";
  for (const [label, id] of [
    ["Original registration", detail.lineage?.previousSubmissionId],
    ["Corrected registration", detail.lineage?.nextSubmissionId],
  ] as const) {
    if (!id) continue;

    const link = document.createElement("a");
    link.href = `?submission=${encodeURIComponent(id)}`;
    link.textContent = label;
    lineage.append(link);
  }
  if (lineage.childElementCount) panel.append(lineage);
  panel.append(
    answerSummary({
      definition: detail.publication.definition,
      answers: detail.answers,
      lookupLabel: (id) => detail.lookupLabels[id] ?? id,
      attachment(id) {
        const link = document.createElement("a");
        link.href = `/api/review/${detail.task.submissionId}/attachments/${encodeURIComponent(id)}`;
        link.textContent = detail.uploads[id] ?? "Download attachment";
        return link;
      },
    }),
  );
  if (detail.task.decision) return;

  const approve = button("Approve");
  const reject = button("Reject");
  reject.className = "secondary";
  const actions = document.createElement("div");
  actions.className = "actions";
  const correct = button("Request correction");
  correct.className = "secondary";
  actions.append(approve, reject, correct);
  panel.append(actions);

  async function decide(decision: Decision): Promise<void> {
    approve.disabled = true;
    reject.disabled = true;
    correct.disabled = true;
    try {
      const result = await request<{ applied: boolean }>(path, { decision });
      await renderDetail(submissionId);
      status.textContent = result.applied
        ? "Decision recorded."
        : "This review was already decided.";
    } catch {
      status.textContent =
        "The decision could not be confirmed. Reload to check the current review.";
      approve.disabled = false;
      reject.disabled = false;
      correct.disabled = false;
    }
  }

  approve.addEventListener("click", () => void decide("approved"));
  reject.addEventListener("click", () => void decide("rejected"));
  correct.addEventListener("click", () => void decide("correction_requested"));
}

async function renderInbox(): Promise<void> {
  const tasks = await request<readonly ReviewTask[]>("/api/review");
  const metrics = document.createElement("div");
  metrics.className = "inbox-metrics";
  for (const [label, count] of [
    ["Registrations", tasks.length],
    ["Awaiting decision", tasks.filter((task) => task.decision === null).length],
    [
      "Corrections requested",
      tasks.filter((task) => task.decision === "correction_requested").length,
    ],
  ] as const) {
    const metric = document.createElement("div");
    metric.className = "inbox-metric";
    const total = document.createElement("strong");
    total.textContent = String(count);
    const description = document.createElement("span");
    description.textContent = label;
    metric.append(total, description);
    metrics.append(metric);
  }
  const filters = document.createElement("div");
  filters.className = "inbox-filters";
  const query = document.createElement("input");
  query.type = "search";
  query.placeholder = "Search company name";
  query.setAttribute("aria-label", "Search company name");
  const filter = document.createElement("select");
  filter.setAttribute("aria-label", "Filter by decision");
  filter.append(
    new Option("All decisions", "all"),
    new Option("Awaiting decision", "pending"),
    new Option("Approved", "approved"),
    new Option("Rejected", "rejected"),
    new Option("Correction requested", "correction_requested"),
  );
  filters.append(query, filter);
  const list = document.createElement("ul");
  list.className = "review-list";
  const empty = document.createElement("p");
  empty.className = "review-empty";
  empty.setAttribute("aria-live", "polite");

  function renderTasks(): void {
    list.replaceChildren();
    const search = query.value.trim().toLocaleLowerCase();
    for (const task of tasks) {
      if (!task.company.toLocaleLowerCase().includes(search)) continue;
      if (filter.value !== "all" && filter.value !== (task.decision ?? "pending")) continue;

      const entry = document.createElement("li");
      const link = document.createElement("a");
      link.href = `?submission=${encodeURIComponent(task.submissionId)}`;
      link.textContent = task.company;
      entry.append(link, decisionBadge(task.decision));
      list.append(entry);
    }
    empty.hidden = list.childElementCount > 0;
    empty.textContent =
      tasks.length === 0
        ? "Submitted registrations will appear here."
        : "No registrations match your filters.";
  }
  query.addEventListener("input", renderTasks);
  filter.addEventListener("change", renderTasks);
  panel.append(metrics, filters, list, empty);
  renderTasks();
}

void (selected ? renderDetail(selected) : renderInbox()).catch(() => {
  status.textContent = "The review inbox is unavailable.";
});
